//! Multi-account manager: every signed-in account keeps a live connection and
//! update task by default, so all of them ring from the tray. With the opt-in
//! `lazyAccounts` setting (E1) only the ACTIVE account stays live; the others
//! go lazy — no pool, no update task — to bound steady-state RAM. Their unread
//! is swept from SQLite (read-only) so the tray total stays fresh, and switching
//! back reconnects them. AyuMode (ghost read/typing/online) applies to the
//! active account only; a lazy account holds no client and sends nothing.
//!
//! `grammers_client::Client` is a cheap, thread-safe handle; all network I/O
//! for one account is driven by one background task (`SenderPoolRunner::run`).
//! The mutex here only orders the login steps and the account set, it is not
//! needed to use the clients.
//!
//! On disk (`<data_dir>/accounts/`): each account lives in `<user_id>/`
//! with its `project_alpha.db` (session + cache) and `account.json` (profile);
//! a login in progress lives in `pending-<n>/` until it is renamed to the
//! final slot. Windows refuses to rename a directory whose database is open,
//! so adopting a finished login stops the pool and closes the database
//! first, then reconnects from the renamed path.

use std::collections::HashMap;
use std::num::NonZeroU32;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use grammers_client::client::{DialogIter, LoginToken, PasswordToken};
use grammers_client::sender::{AutoSleep, ConnectionParams, SaltStore, SenderPool};
use grammers_client::{Client, InvocationError, SignInError};
use grammers_session::{Session, updates::UpdatesLike};
use grammers_client::tl;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde::{Deserialize, Serialize};
use qrcode::QrCode;
use qrcode::render::svg as svg_render;
use tauri::async_runtime::{self, JoinHandle};
use parking_lot::{Mutex as FastMutex, RwLock};
use rustc_hash::{FxHashMap, FxHashSet};
use tokio::sync::{Mutex, Semaphore, mpsc};

use crate::config::{self, ApiKeys};
use crate::error::UiError;
use crate::settings::Settings;
use crate::store::chats as cache;
use crate::store::{self, Db, session::SqliteSession};
use crate::updates::{self, UiSink};

const DB_FILE: &str = "project_alpha.db";
const ACCOUNT_FILE: &str = "account.json";
const ACCOUNTS_DIR: &str = "accounts";
const PENDING_PREFIX: &str = "pending-";
/// Thumbnails, avatars and emoji are small and latency-critical: scrolling a
/// photo chat must never queue behind a full-file download. Their own wider
/// pool keeps them moving even while every file permit is busy.
const PARALLEL_THUMBS: usize = 6;
/// Full files (viewer, save, anti-delete preserve) are big and long: two at a
/// time bound the chunk pumps without letting one burst starve the app.
const PARALLEL_FILES: usize = 2;
/// "Save all" of an album fires one save per item (up to 10). Those run in
/// their OWN single-slot pool so a batch export can never occupy every full
/// file permit and block the viewer.
const PARALLEL_ALBUM_SAVES: usize = 1;
/// The unread total is recomputed at most this often: a burst of events
/// costs one sweep over the accounts' databases, not one per message.
const UNREAD_EVERY: Duration = Duration::from_secs(1);
/// How long an account's reaction capabilities (its Premium flag and the
/// server's emoji -> premium map) are trusted before the server is asked
/// again. Reactions change rarely, and the picker is loaded on every chat
/// open; without the TTL a free account's chat opening would cost two extra
/// round-trips every time, with it only once per slot per window.
const REACTION_STATE_TTL: Duration = Duration::from_secs(20 * 60);
/// A server authorization probe is a real RPC. Revalidate an apparently-ready
/// session at this cadence so revocation is eventually reflected without
/// making every UI state read wait on the network.
const AUTH_PROBE_TTL: Duration = Duration::from_secs(60);

#[derive(Clone, Serialize, Default, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Me {
    pub id: i64,
    pub name: String,
    pub username: Option<String>,
    pub phone: Option<String>,
    /// Profile photo ID, as a string: it does not fit a JavaScript number.
    pub photo_id: Option<String>,
}

/// One row of the frontend's account list.
#[derive(Clone, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AccountInfo {
    pub slot: String,
    pub user_id: i64,
    pub name: String,
    pub username: Option<String>,
    pub phone: Option<String>,
    pub photo_id: Option<String>,
    pub unread: u32,
    /// Whether this account's update task is alive right now.
    pub online: bool,
}

/// The `account.json` beside each database: what `accounts_list` shows
/// without opening a session.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountFile {
    pub id: i64,
    pub name: String,
    pub username: Option<String>,
    pub phone: Option<String>,
    pub photo_id: Option<String>,
}

impl From<&Me> for AccountFile {
    fn from(me: &Me) -> Self {
        Self {
            id: me.id,
            name: me.name.clone(),
            username: me.username.clone(),
            phone: me.phone.clone(),
            photo_id: me.photo_id.clone(),
        }
    }
}

impl From<&AccountFile> for Me {
    /// The last known identity of an account that cannot be asked right now
    /// (offline): the file beside its database.
    fn from(account: &AccountFile) -> Self {
        Self {
            id: account.id,
            name: account.name.clone(),
            username: account.username.clone(),
            phone: account.phone.clone(),
            photo_id: account.photo_id.clone(),
        }
    }
}

/// Which screen the frontend should show.
#[derive(Clone, Serialize, ts_rs::TS)]
#[serde(tag = "stage", rename_all = "camelCase")]
#[ts(export)]
pub enum UiState {
    NeedKeys,
    NeedPhone,
    NeedCode { phone: String },
    NeedPassword { hint: Option<String> },
    /// QR login: `token` is the rendered QR (an SVG image) to show; the user
    /// scans it with the official Telegram app. `expires` is the unix time
    /// the code stops working.
    NeedQr { token: String, expires: i32 },
    Ready { me: Me },
}

enum Login {
    Idle,
    /// The user chose the phone flow from the QR screen; keep showing the
    /// phone form even though no session exists.
    Phone,
    CodeSent { token: LoginToken, phone: String },
    PasswordNeeded(PasswordToken),
    /// 2FA is required, but the last SRP token was consumed or could not be
    /// fetched due to a transient network/timeout error. Keeps the password
    /// screen active so the user can retry without resetting to QR/phone.
    PasswordPending { hint: Option<String> },
    /// A QR code is on screen. The poll task watches for the scan; once it
    /// happens, it flips `scanned` and the next `check_qr`/`state` finishes
    /// the login through the normal `ready` path. The string is the rendered
    /// QR (SVG) the window shows.
    Qr {
        svg: String,
        /// The poll task's "the user scanned" signal.
        scanned: Arc<std::sync::atomic::AtomicBool>,
        /// Unix seconds when Telegram stops accepting the token; without it
        /// the screen would keep showing a QR nobody can scan anymore.
        expires: i32,
    },
}

struct Connection {
    client: Client,
    media_client: Option<Client>,
    media_pool_task: Option<JoinHandle<()>>,
    session: Arc<SqliteSession>,
    db: Db,
    pool_task: JoinHandle<()>,
    /// The only receiving end of the pool's update channel; handed to the
    /// update task once the account is authorized.
    updates: Option<mpsc::Receiver<UpdatesLike>>,
    update_task: Option<ManagedTask>,
    me: Option<Me>,
    /// Last known state of the update task, written by it on every connect
    /// or drop, read by `accounts_list`.
    online: Arc<std::sync::atomic::AtomicBool>,
    /// Whether the update task is still running (tauri's JoinHandle exposes
    /// no is_finished): the wrapper clears it when `run` ends, the offline
    /// supervisor reads it to tell a dead task from a rebuilt one.
    update_alive: Arc<std::sync::atomic::AtomicBool>,
    /// When `is_authorized` was last checked. This also throttles repeated
    /// offline failures; a recent check never proves more than its result did.
    auth_probe_at: Option<Instant>,
    /// The `connection_seq` value stamped when this connection was built.
    /// Supervisors and the half-finished `connect_slot` compare it after every
    /// lock reacquire, so a stale task can never write an identity/file into —
    /// or disconnect — a replacement built after a logout/re-add or a proxy
    /// rebuild (A-M1).
    generation: u64,
    /// The proxy this pool was built with (`None` = direct). A SenderPool fixes
    /// its ConnectionParams at creation, so this snapshot lets `reconnect_all`
    /// tell a mid-login connection that still dials the OLD proxy and must be
    /// rebuilt (B2). Read by the reconnect tests; production distinguishes a
    /// stale proxy through `connection_is_current`.
    #[allow(dead_code)]
    proxy_url: Option<String>,
    /// Route signature applied when building this pool (`net::route_signature`).
    route_sig: String,
}

/// One signed-in (or signing-in) account: everything the single-account
/// `Telegram` used to hold per connection, plus its login state and paths.
struct Account {
    slot: String,
    connection: Option<Connection>,
    login: Login,
    ui: Arc<UiSink>,
}

struct Inner {
    keys: Option<ApiKeys>,
    accounts: HashMap<String, Account>,
    /// The slot existing commands address; empty until an account is ready.
    active: String,
    /// The pending login in progress, if any: `pending-<n>`.
    adding: Option<String>,
    /// Guards the throttled unread recompute (see `refresh_unread`).
    unread_checked: Option<std::time::Instant>,
    /// E1: slots demoted to lazy — signed-in accounts that hold NO live
    /// connection or update task. Their unread is swept from SQLite (read-only)
    /// instead, and a switch back reconnects them. Kept under the manager lock
    /// so the update supervisor reads it atomically with the account state and
    /// stands down rather than rebuilding a connection we intentionally dropped.
    lazy: std::collections::HashSet<String>,
    /// Cached per-lazy-slot unmuted unread count so hot callers such as
    /// `publish_window_unread` and `accounts_list` avoid reopening offline SQLite
    /// databases on every active-chat update. Invalidated on connect, switch,
    /// logout, adopt, and periodic recompute sweeps.
    lazy_unread_cache: HashMap<String, i64>,
    /// Handle of the live QR poll task. Stopping it awaits the inner task's
    /// exit and drops its client/session before a rename: on Windows an open
    /// session/DB inside the scratch account tree makes `adopt`'s rename fail
    /// with access denied.
    qr_task: Option<ManagedTask>,
    /// The slot whose QR the live poll task watches. The generation is global
    /// (one poller at a time), so exporting for a different slot retires this
    /// one's stale QR — otherwise cancelling an add would leave the previous
    /// account showing a code nobody polls anymore.
    qr_slot: Option<String>,
    /// When each slot last exported a QR token. Throttles the AUTOMATIC
    /// re-export on expiry: with the local clock ahead of the server (skew)
    /// every 2 s check would otherwise churn a fresh token faster than the
    /// user can scan it. An explicit `qr_refresh` bypasses the throttle.
    qr_exported_at: HashMap<String, std::time::Instant>,
}

/// What the chat commands need; cheap to clone out of the lock so network
/// calls never hold it.
#[derive(Clone)]
pub struct Handles {
    pub client: Client,
    pub(crate) media_client: Option<Client>,
    pub session: Arc<SqliteSession>,
    pub db: Db,
    /// The account these handles belong to — captured under the manager
    /// lock at checkout, so later per-account decisions (offline packets,
    /// picture batches, media paths) never guess from a busy try_lock.
    pub slot: String,
    /// The same account's event sink and identity, captured in that checkout.
    /// Long RPCs must use these rather than asking who is active afterwards.
    pub ui: Arc<UiSink>,
    pub self_id: i64,
    /// The slot's lifecycle generation at checkout (see `slot_is_current`).
    /// Long-running operations re-check it after their awaits before touching
    /// the account's files, so a concurrent logout/adopt makes them no-op
    /// instead of recreating an erased tree (A-C3).
    pub generation: u64,
}

impl Handles {
    /// Returns the dedicated split-route media client when configured, otherwise the primary client.
    pub(crate) fn media_client(&self) -> &Client {
        self.media_client.as_ref().unwrap_or(&self.client)
    }
}

/// Album uploads share token strings only within their account. Keeping the
/// slot in the key prevents a switch from draining another account's files.
pub(crate) fn upload_key(slot: &str, token: &str) -> (String, String) {
    (slot.to_owned(), token.to_owned())
}

/// A picture request waiting for its peer's coalesced get_messages_by_id.
type PictureWaiter =
    tokio::sync::oneshot::Sender<Result<Option<grammers_client::message::Message>, UiError>>;

/// Hands a finished picture batch to its waiters. Generic over the payload
/// so the distribution rules are unit-testable without a network or a real
/// `Message`: duplicate ids in one window (a retry) each get their own
/// clone, a missing id is `Ok(None)`, and a failed fetch errors EVERY
/// waiter with the same code/message instead of leaving some hanging.
fn deliver_picture_batch<T: Clone>(
    batch: Vec<(i32, tokio::sync::oneshot::Sender<Result<Option<T>, UiError>>)>,
    result: Result<HashMap<i32, T>, UiError>,
) {
    match result {
        Ok(by_id) => {
            for (id, tx) in batch {
                // get, not remove: duplicates each get their own clone.
                let _ = tx.send(Ok(by_id.get(&id).cloned()));
            }
        }
        Err(err) => {
            for (_, tx) in batch {
                // Clone the whole error: `UiError::new` dropped the flood-wait
                // hint a FLOOD_WAIT batch failure must carry to the UI.
                let _ = tx.send(Err(err.clone()));
            }
        }
    }
}


/// Request-size limits: `GetMessagesByIDs` takes at most 100 ids per call,
/// `GetCustomEmojiDocuments` at most 200.
const MESSAGE_ID_CHUNK: usize = 100;
const EMOJI_ID_CHUNK: usize = 200;
/// The emoji collection window: one round-trip serves every emoji requested in
/// this span, so opening an emoji panel costs one invoke instead of one each.
const EMOJI_BATCH_WINDOW: Duration = Duration::from_millis(50);

/// De-duplicated ids in first-seen order, cut into request-sized chunks.
/// Duplicates in one coalescing window are retries of the same id, not separate
/// consumers, so they must cost one lookup, not one per waiter.
fn unique_chunks<T: Copy + Eq + std::hash::Hash>(
    ids: impl IntoIterator<Item = T>,
    limit: usize,
) -> Vec<Vec<T>> {
    let mut seen = FxHashSet::default();
    let mut chunks = Vec::new();
    let mut current = Vec::new();
    for id in ids {
        if !seen.insert(id) {
            continue;
        }
        current.push(id);
        if current.len() == limit {
            chunks.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        chunks.push(current);
    }
    chunks
}

/// Key of one single-flight media path. The slot and its lifecycle generation
/// ride along: a logout/adopt bumps the generation, so work started for the old
/// session is never joined (or its result reused) by the next one.
#[derive(Clone, PartialEq, Eq, Hash)]
pub(crate) enum MediaKey {
    Avatar {
        slot: String,
        generation: u64,
        peer_id: i64,
        photo_id: i64,
    },
    ProfilePhoto {
        slot: String,
        generation: u64,
        peer_id: i64,
        photo_id: i64,
        from_history: bool,
    },
    MessageImage {
        slot: String,
        generation: u64,
        peer_id: i64,
        message_id: i32,
    },
    CustomEmoji {
        slot: String,
        generation: u64,
        document_id: i64,
    },
}

impl MediaKey {
    fn slot(&self) -> &str {
        match self {
            Self::Avatar { slot, .. }
            | Self::ProfilePhoto { slot, .. }
            | Self::MessageImage { slot, .. }
            | Self::CustomEmoji { slot, .. } => slot,
        }
    }
}

/// Custom-emoji document requests waiting for the 50 ms / 200-id collector, by
/// (slot, lifecycle generation). The first caller starts the timer; the rest
/// join it, and ONE `GetCustomEmojiDocuments` serves the whole batch.
struct EmojiBatch {
    handles: Handles,
    ids: Vec<i64>,
    waiters: Vec<(
        i64,
        tokio::sync::oneshot::Sender<Result<crate::media::ImageSource, UiError>>,
    )>,
}

/// Key of one shared full-file download.
#[derive(Clone, PartialEq, Eq, Hash)]
struct FileKey {
    slot: String,
    generation: u64,
    peer_id: i64,
    message_id: i32,
}

/// Registered before the first metadata or disk lookup so a fast close can
/// withdraw exactly this viewer, even if it hasn't joined a transfer yet.
pub(crate) struct FileViewer<'a> {
    tg: &'a Accounts,
    channel_id: u32,
    pub(crate) generation: u64,
    pub(crate) token: Arc<crate::download::CancelToken>,
}

impl Drop for FileViewer<'_> {
    fn drop(&mut self) {
        self.tg
            .file_viewers
            .lock()
            .remove(&self.channel_id);
    }
}

/// One transfer per file. The caller list is also its reference count.
pub(crate) struct FileFlight {
    cancel: Arc<crate::download::CancelToken>,
    result: std::sync::Mutex<Option<Result<String, UiError>>>,
    notify: tokio::sync::Notify,
    progress: tokio::sync::broadcast::Sender<u64>,
    /// Oldest first for legacy cancellation requests without a channel ID.
    callers: std::sync::Mutex<Vec<Arc<crate::download::CancelToken>>>,
}

impl FileFlight {
    fn new(first: Arc<crate::download::CancelToken>) -> Self {
        Self {
            cancel: Arc::new(crate::download::CancelToken::new()),
            result: std::sync::Mutex::new(None),
            notify: tokio::sync::Notify::new(),
            // Small buffer: progress ticks are decorations, so a lagging waiter
            // skips ticks instead of stalling the download.
            progress: tokio::sync::broadcast::channel(16).0,
            callers: std::sync::Mutex::new(vec![first]),
        }
    }

    fn try_join(&self, token: &Arc<crate::download::CancelToken>) -> bool {
        // Last departure and admission must be serialized. A late opener
        // either keeps this transfer alive or gets a fresh one.
        let mut callers = self.callers.lock().unwrap_or_else(|e| e.into_inner());
        if self.cancel.is_cancelled() {
            return false;
        }
        callers.push(Arc::clone(token));
        true
    }

    fn publish(&self, result: Result<String, UiError>) {
        let mut slot = self
            .result
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if slot.is_none() {
            *slot = Some(result);
            drop(slot);
            self.notify.notify_waiters();
        }
    }

    fn result(&self) -> Option<Result<String, UiError>> {
        self.result
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Compatibility with clients that didn't send a progress channel ID.
    fn cancel_one(&self) -> bool {
        let callers = self
            .callers
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match callers.iter().rev().find(|token| !token.is_cancelled()) {
            Some(token) => {
                token.cancel();
                true
            }
            None => false,
        }
    }
}

/// One caller's membership in a shared file download. Dropping it (viewer
/// closed, webview reload, early error) gives up this caller's interest; the
/// download is cancelled only when nobody is interested anymore.
pub(crate) struct FileCall<'a> {
    tg: &'a Accounts,
    key: FileKey,
    flight: Arc<FileFlight>,
    /// This caller's own interest token. Cancelling it withdraws THIS caller
    /// without affecting the shared transfer.
    token: Arc<crate::download::CancelToken>,
    leader: bool,
    joined: bool,
    published: bool,
}

impl FileCall<'_> {
    pub(crate) fn is_leader(&self) -> bool {
        self.leader
    }

    /// The token the actual transfer watches: flipped by the last `abandon`.
    pub(crate) fn shared_cancel(&self) -> Arc<crate::download::CancelToken> {
        Arc::clone(&self.flight.cancel)
    }

    /// Byte-progress fan-out: the leader reports here, waiters replay it.
    pub(crate) fn progress_sender(&self) -> tokio::sync::broadcast::Sender<u64> {
        self.flight.progress.clone()
    }

    fn abandon(&mut self) {
        if !self.joined {
            return;
        }
        self.joined = false;
        let mut callers = self.flight.callers.lock().unwrap_or_else(|e| e.into_inner());
        callers.retain(|token| !Arc::ptr_eq(token, &self.token));
        if callers.is_empty() {
            self.flight.cancel.cancel();
            // Joining takes the registry lock first. Don't invert that order.
            drop(callers);
            self.tg.remove_file_flight(&self.key, &self.flight);
        }
    }

    /// Runs the shared work. The leader's own cancellation withdraws it from
    /// the caller list first: when another caller remains, the transfer keeps going
    /// and only this caller gets `CANCELLED`.
    pub(crate) async fn run_leader<F, Fut>(&mut self, work: F) -> Result<String, UiError>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<String, UiError>>,
    {
        let token = Arc::clone(&self.token);
        let mut work = std::pin::pin!(work());
        let mut cancelled = false;
        let result = tokio::select! {
            biased;
            () = token.cancelled() => {
                self.abandon();
                cancelled = true;
                work.as_mut().await
            }
            result = work.as_mut() => result,
        };
        self.flight.publish(result.clone());
        self.published = true;
        self.tg.remove_file_flight(&self.key, &self.flight);
        if cancelled {
            Err(crate::download::cancelled_error())
        } else {
            result
        }
    }

    /// Waits for the shared outcome, replaying the leader's progress. Like the
    /// leader, a withdrawn caller returns `CANCELLED` without stopping the
    /// transfer for the others.
    pub(crate) async fn wait(&self, mut progress: impl FnMut(u64)) -> Result<String, UiError> {
        let mut ticks = self.flight.progress.subscribe();
        let mut ticks_open = true;
        loop {
            let notified = self.flight.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if let Some(result) = self.flight.result() {
                if self.token.is_cancelled() {
                    return Err(crate::download::cancelled_error());
                }
                return result;
            }
            tokio::select! {
                biased;
                () = self.token.cancelled() => return Err(crate::download::cancelled_error()),
                event = ticks.recv(), if ticks_open => match event {
                    Ok(bytes) => progress(bytes),
                    // Skipped ticks are decoration; keep listening.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => ticks_open = false,
                },
                () = notified => {}
            }
        }
    }
}

impl Drop for FileCall<'_> {
    fn drop(&mut self) {
        if self.leader && !self.published {
            // The leader vanished (aborted task, panic, early return): give the
            // waiters an error rather than leaving them parked on a flight
            // nobody owns anymore.
            self.flight
                .publish(Err(UiError::internal("the download leader was dropped")));
            self.tg.remove_file_flight(&self.key, &self.flight);
        }
        self.abandon();
    }
}

/// Removes a media flight from the registry when its leader ends. If the leader
/// is dropped mid-work (webview reload), the waiters get an error instead of
/// hanging on a result that will never come.
struct MediaFlightLeader<'a> {
    tg: &'a Accounts,
    key: MediaKey,
    flight: Arc<crate::download::SharedFlight<String>>,
    done: bool,
}

impl MediaFlightLeader<'_> {
    fn finish(&mut self, result: Result<String, UiError>) {
        self.flight.complete(result);
        self.done = true;
        self.tg.remove_media_flight(&self.key, &self.flight);
    }
}

impl Drop for MediaFlightLeader<'_> {
    fn drop(&mut self) {
        if !self.done {
            self.flight.complete(Err(UiError::internal(
                "the media fetch leader was dropped",
            )));
            self.tg.remove_media_flight(&self.key, &self.flight);
        }
    }
}

/// Serves one custom-emoji document batch: deduplicated ids, at most
/// `EMOJI_ID_CHUNK` per `GetCustomEmojiDocuments` call (never under a thumbnail
/// permit), then every waiter by its id. A failed call errors every waiter with
/// the same code instead of leaving one hanging.
async fn run_emoji_batch(batch: EmojiBatch) {
    let ids = unique_chunks(batch.ids.iter().copied(), EMOJI_ID_CHUNK);
    let result: Result<HashMap<i64, crate::media::ImageSource>, UiError> =
        crate::download::timed(
            "emoji metadata",
            crate::download::METADATA_TIMEOUT,
            async {
                let mut by_id = HashMap::new();
                for chunk in ids {
                    let documents = batch
                        .handles
                        .client
                        .invoke(&tl::functions::messages::GetCustomEmojiDocuments {
                            document_id: chunk,
                        })
                        .await?;
                    for document in documents {
                        if let tl::enums::Document::Document(document) = document {
                            if let Some(source) = crate::media::custom_emoji(&document) {
                                by_id.insert(document.id, source);
                            }
                        }
                    }
                }
                Ok(by_id)
            },
        )
        .await;
    match result {
        Ok(by_id) => {
            for (id, tx) in batch.waiters {
                let _ = tx.send(
                    by_id
                        .get(&id)
                        .cloned()
                        .ok_or_else(|| UiError::new("MEDIA_EMPTY", "the emoji is not available")),
                );
            }
        }
        Err(err) => {
            for (_, tx) in batch.waiters {
                // Same clone-not-new rule as the picture batch: keep
                // `wait_seconds` for flood waits.
                let _ = tx.send(Err(err.clone()));
            }
        }
    }
}

/// Where the paged dialog list currently stands.
pub struct DialogCursor {
    pub state: DialogCursorState,
    pub loaded: usize,
    /// A full-resync generation, used by the frontend to replace stale pages.
    pub generation: u64,
}

/// Active paging state vs. compacted finished state (drops `DialogIter` and
/// `seen` as soon as a full generation finishes).
pub enum DialogCursorState {
    Active {
        iter: Box<DialogIter>,
        /// Peers actually returned during THIS generation. Final destructive
        /// reconciliation happens only when the iterator is exhausted.
        seen: std::collections::HashSet<i64>,
        /// Per-dialog `live_rev` snapshot captured once at generation start
        /// (`None` until the first page fetch snapshots `dialogs`) so final
        /// reconciliation spares dialogs created or updated live mid-resync (#014),
        /// even when all dialogs started at `live_rev == 0`.
        start_revs: Option<std::collections::HashMap<i64, i64>>,
        /// Settings captured at generation start, so a mid-resync toggle cannot
        /// mix old and new retention/pin semantics.
        preserve_removed: bool,
        unlimited_pins: bool,
    },
    Done,
}

/// What one account may send as a reaction, as last fetched from the server.
/// Deliberately a couple of kilobytes: the emoji -> Premium map and the list
/// hash only, never the TL documents (`availableReaction` carries five per
/// entry, most of them animations) — the memory budget does not allow keeping
/// those around for a picker filter.
#[derive(Clone)]
pub(crate) struct ReactionStateCache {
    /// The account itself: `User.premium`.
    pub premium: bool,
    /// The server's `availableReaction.reaction` emoticon, exactly as the
    /// server spells it -> its `premium` flag; `true` means "requires
    /// Premium". Only reactions the server currently offers (`!inactive`)
    /// are listed. Keys stay raw because the picker hands the window the
    /// server's own strings (the window toggles a reaction by comparing a
    /// picker choice with the message pills' raw emoticons); comparisons go
    /// through [`reaction_key`].
    pub free_map: HashMap<String, bool>,
    /// `messages.availableReactions.hash` of the list above, sent back so an
    /// unchanged list answers `NotModified` instead of the whole document.
    pub hash: i32,
    /// When the server answered; drives [`ReactionStateCache::is_fresh`].
    pub fetched_at: Instant,
}

impl ReactionStateCache {
    /// Whether the entry can answer without a round-trip.
    fn is_fresh(&self, now: Instant) -> bool {
        now.saturating_duration_since(self.fetched_at) < REACTION_STATE_TTL
    }

    /// Whether the server flags `emoticon` as Premium-only. Both sides are
    /// matched through [`reaction_key`], so a presentation mark on either the
    /// chat's copy or the server's spelling cannot hide a match.
    pub(crate) fn premium_only(&self, emoticon: &str) -> bool {
        let key = reaction_key(emoticon);
        self.free_map
            .iter()
            .any(|(raw, premium)| *premium && reaction_key(raw) == key)
    }
}

/// Telegram stores and compares reaction emoji without the "emoji
/// presentation" mark (U+FE0F) that keyboards and pickers add; the red heart
/// is the usual victim. INTERNAL comparisons only (the Premium map lookups)
/// go through this, so a mark on either side cannot hide a match; the picker
/// itself keeps the server's own spelling.
pub(crate) fn reaction_key(emoji: &str) -> String {
    emoji.replace('\u{fe0f}', "")
}

/// The emoticon -> requires-Premium map from `messages.availableReactions`,
/// keyed by the server's own emoticon spelling (see [`ReactionStateCache`]).
/// Inactive entries are dropped: the server no longer offers them at all.
/// The documents are discarded here, at the boundary.
fn reaction_premium_map(list: Vec<tl::enums::AvailableReaction>) -> HashMap<String, bool> {
    list.into_iter()
        .filter_map(|reaction| match reaction {
            tl::enums::AvailableReaction::Reaction(reaction) if !reaction.inactive => {
                Some((reaction.reaction, reaction.premium))
            }
            _ => None,
        })
        .collect()
}

pub struct Accounts {
    config_dir: PathBuf,
    data_dir: PathBuf,
    /// The root of the per-account media trees (`<cache_dir>` is already
    /// `<app cache>/media`, inside the WebView's asset scope).
    cache_dir: PathBuf,
    inner: Mutex<Inner>,
    /// The app, for tray tooltips and per-sink notifications; set once at
    /// start-up.
    app: OnceLock<tauri::AppHandle>,
    /// The window's channel, attached by `subscribe`; handed to every
    /// account sink as it is created.
    window_channel: FastMutex<Option<tauri::ipc::Channel<Vec<crate::updates::UiEventEnvelope>>>>,
    /// Separate from `inner` so paging dialogs does not block other commands.
    /// Keyed by account slot: each account's cursor has its own async mutex,
    /// so a slow GetDialogs for one account cannot block a switch/logout (or
    /// another account's paging) while this map is locked only briefly.
    pub dialog_cursor: std::sync::Mutex<
        std::collections::HashMap<String, Arc<tokio::sync::Mutex<DialogCursor>>>,
    >,
    /// Per-slot async serialization around local SQLite operations and
    /// account directory deletion so sleeping slots (`dialog_cursor` is `None`)
    /// never race between `with_slot_db_local` and `forget_account`.
    local_db_locks: std::sync::Mutex<HashMap<String, std::sync::Weak<tokio::sync::Mutex<()>>>>,
    /// Per-account reaction capabilities for the picker filter, keyed by
    /// (slot, lifecycle generation): a re-login that reuses a slot name can
    /// never serve the previous account's Premium flag or emoji list. Bounded
    /// by the account set; entries die with their slot's lifecycle bump
    /// (logout and adopt alike).
    reaction_state: RwLock<HashMap<(String, u64), Arc<ReactionStateCache>>>,
    /// Monotonic generation for the process-wide reaction cache. A RAM trim
    /// advances it before clearing the map so an RPC that was already in
    /// flight cannot publish its stale result after the trim.
    reaction_cache_epoch: std::sync::atomic::AtomicU64,
    /// Monotonic ID of every new full-resync generation.
    pub dialog_generation: std::sync::atomic::AtomicU64,
    /// Thumbnail/avatar/emoji downloads: a wide pool, independent of files.
    pub thumb_downloads: Arc<Semaphore>,
    /// Full-file downloads (viewer, save, anti-delete preserve).
    pub file_downloads: Arc<Semaphore>,
    message_cache: crate::media_cache::Registry,
    /// Five-second read-only disk snapshots, separated by account lifecycle.
    storage_breakdowns: std::sync::Mutex<HashMap<(String, u64), (std::time::Instant, crate::media_cache::CacheBreakdown)>>,
    pub(crate) offline_warmup: Arc<std::sync::Mutex<crate::warmup::OfflineWarmup>>,
    thumb_preloads: crate::warmup::Preloads,
    /// Successful image writes per slot and lifetime of queued trim tasks.
    thumbnail_writes: std::sync::Mutex<HashMap<String, (u8, Arc<()>)>>,
    /// Album "save all" exports: one at a time, apart from `file_downloads`.
    pub album_saves: Arc<Semaphore>,
    /// Files uploaded for an album and not sent yet, by (account slot, token).
    pub uploads: std::sync::Mutex<
        std::collections::HashMap<(String, String), grammers_client::media::Uploaded>,
    >,
    /// Pending picture fetches grouped by (account, peer): concurrent
    /// message_image calls within a short window share ONE get_messages_by_id
    /// round-trip. The first caller's Handles ride with the batch, so a
    /// mid-window account switch cannot redirect the fetch to another
    /// account — and two accounts in the same chat never share a batch.
    image_batches:
        Arc<std::sync::Mutex<HashMap<(String, u64, i64), (Handles, Vec<(i32, PictureWaiter)>)>>>,
    /// Single-flight results for avatar/message-image/custom-emoji work, by
    /// (slot, lifecycle generation, key): concurrent requests for one picture
    /// share ONE fetch instead of each spending a round-trip.
    media_flights:
        std::sync::Mutex<HashMap<MediaKey, Arc<crate::download::SharedFlight<String>>>>,
    /// Custom-emoji documents waiting for the 50 ms / 200-id collector, by
    /// (slot, lifecycle generation).
    emoji_batches: Arc<std::sync::Mutex<HashMap<(String, u64), EmojiBatch>>>,
    /// In-flight shared full-file downloads by (slot, lifecycle, peer, message).
    /// Callers join one and leave independently; the transfer stops only when
    /// the last one leaves (see `FileFlight`).
    file_flights: std::sync::Mutex<HashMap<FileKey, Arc<FileFlight>>>,
    /// The main window's live progress channels, including policy and cache checks.
    file_viewers: FastMutex<FxHashMap<u32, (FileKey, Arc<crate::download::CancelToken>)>>,
    /// Privacy switches (ghost mode, anti-delete); shared with the background
    /// update tasks, hence the `Arc`.
    pub settings: Arc<Settings>,
    /// Unified networking stack (TG WS-Proxy, WebProxy, MTProto dd/ee, SOCKS5, DoH, VPN bypass).
    pub net: Arc<crate::net::NetManager>,
    /// Rust-backed PIN / Panic PIN & hidden accounts state.
    pub security: Arc<crate::security::SecurityStore>,
    /// Bumped every time a QR login starts or the running one is abandoned
    /// (phone fallback, forgotten account). QR pollers capture the value at
    /// spawn and quit once the live counter moves past it: they own no locks,
    /// so this counter is the only handle anyone has on them.
    qr_generation: Arc<std::sync::atomic::AtomicU64>,
    /// Set by the QR poller when Telegram rejects the token for good (expired /
    /// replaced) while the local clock still thinks it is valid (clock-behind
    /// skew). `current_for` then re-exports instead of showing a dead QR until
    /// the local expiry. Reset on every fresh export; one poller lives at a time.
    qr_dead: Arc<std::sync::atomic::AtomicU64>,
    /// One trailing unread sweep may be pending at a time (see
    /// `schedule_unread_retry`): the last change of a burst must reach the
    /// tray even when no further event arrives to trigger a sweep.
    unread_trailing: UnreadRetry,
    /// Monotonic sequence for unread sweeps so a slow sweep cannot overwrite a newer total.
    unread_sweep_seq: std::sync::atomic::AtomicU64,
    /// One delayed offline packet may be pending at a time PER ACCOUNT
    /// (ghost online): a burst of sends costs one packet, not one per
    /// message — but account B's send must never coalesce into account A's
    /// packet, or B would stay online after its own send.
    offline_pending: std::sync::Mutex<HashMap<String, Arc<std::sync::atomic::AtomicBool>>>,
    /// Slots with a pending connect-retry task (transient fetch_me failure):
    /// one retry chain per account, not one per failed attempt.
    connect_retrying: Arc<std::sync::Mutex<std::collections::HashSet<String>>>,
    /// Monotonic per-slot LIFECYCLE generation, bumped whenever the account is
    /// forgotten/logged out or adopted away from a scratch slot. Handles capture
    /// it at checkout; long-running tasks gate on `slot_is_current` so a logout
    /// mid-flight cannot be resurrected by a late file write (A-C3). A mere
    /// reconnect does NOT bump it, so a network blip never cancels live work.
    slot_lifecycle: Arc<RwLock<HashMap<String, u64>>>,
    /// Slots with a logout/revoke in flight. `reconnect_all` skips them: a
    /// concurrent proxy change must not kill the temporary revoke connection
    /// before sign_out completes, or the server session stays alive (A2).
    logging_out: Arc<std::sync::Mutex<HashMap<String, LogoutEntry>>>,
    /// Monotonic per-CONNECTION sequence: every fresh `Connection` stamps the
    /// next value, so a supervisor or a half-finished connect can tell its own
    /// connection from a replacement (A-M1).
    connection_seq: std::sync::atomic::AtomicU64,
    /// Desired active chat + optional forum topic for the active account (#041).
    desired_active_view: RwLock<crate::updates::ActiveView>,
    /// Serializes concurrent `reconnect_all` invocations so proxy/advanced changes
    /// cannot race each other while rebuilding pools.
    reconnect_lock: tokio::sync::Mutex<()>,
    route_syncing: Arc<std::sync::atomic::AtomicBool>,
    route_sync_pending: Arc<std::sync::atomic::AtomicBool>,
    last_proxy_rotation: std::sync::Mutex<Option<Instant>>,
    /// Test-only network injection: forces `is_authorized`/`fetch_me` results
    /// so the identity-boundary paths can be exercised offline (A-C1/A-C2).
    #[cfg(test)]
    test_net: std::sync::Mutex<TestNet>,
    /// F-2 test seam: parks `reconnect_all` right before the per-slot rebuild
    /// decision so a test can flip an account mid-login → ready inside the
    /// window the old stale snapshot used to act on.
    #[cfg(test)]
    reconnect_gate: std::sync::Mutex<Option<ReconnectGate>>,
}

/// F-2 test seam: `parked` fires when reconnect_all reaches the rebuild
/// decision; the test then flips the account and releases `resume`.
#[cfg(test)]
#[derive(Clone)]
struct ReconnectGate {
    parked: Arc<tokio::sync::Notify>,
    resume: Arc<tokio::sync::Notify>,
}

/// Test-only barrier inside `revoke_sign_out` for deterministic logout race
/// tests (concurrent logout coalescing, waiter cancellation, lifecycle bump).
#[cfg(test)]
#[derive(Clone)]
struct SignOutGate {
    slot: String,
    parked: Arc<tokio::sync::Notify>,
    resume: Arc<tokio::sync::Notify>,
}

/// Offline overrides for the two server round-trips the identity boundary
/// depends on. `authorized`/`me` persist (every call sees them); the `_err`
/// overrides are consumed once, modelling a transient failure followed by
/// recovery on the next attempt.
#[cfg(test)]
#[derive(Default)]
struct TestNet {
    authorized: Option<bool>,
    authorized_calls: usize,
    authorized_err: Option<UiError>,
    me: Option<Me>,
    me_err: Option<UiError>,
    /// Persistent "offline" override: every probe errors (not consumed), so
    /// `current_for` resolves each account from its cached account.json instead
    /// of the network. Lets a multi-account startup test connect EVERY account
    /// fully offline without a single shared `me` override adopting one slot
    /// into another.
    offline: bool,
    /// B3 test seam: every remote sign-out attempt records the slot and whether
    /// its directory was still on disk at that moment — a logout must attempt
    /// the revoke BEFORE the local erase, even for a lazy/offline account.
    sign_out_attempts: Vec<(String, bool)>,
    /// Consumed once: forces the next remote sign-out to fail (models an
    /// offline machine or a revoked key), so a test can prove the local erase
    /// still proceeds.
    sign_out_err: Option<UiError>,
    /// Consumed once when matching `slot`: parks `revoke_sign_out` until released.
    sign_out_gate: Option<SignOutGate>,
    /// QR-scan password probe override: `Some(Some(token))` = the account has
    /// 2FA (finish_qr_login asks for the password), `Some(None)` = the scan
    /// already authorized the session (finish straight to Ready). Consumed
    /// once; `None` leaves the real `account.getPassword` round-trip.
    password: Option<Option<PasswordToken>>,
    /// Consumed once: a raw `account.Password` run through the REAL validation
    /// guard (`password_token_from`), so tests exercise the SRP/KDF checks
    /// rather than bypassing them with a ready-made token.
    password_raw: Option<tl::types::account::Password>,
    /// Consumed once: forces the next password probe to fail, so a test can
    /// prove a confirmed scan is kept (not re-exported) across a network blip.
    password_err: Option<UiError>,
    /// Tests that open a fresh login screen (including after logout) are local
    /// by default. Only an explicitly ignored integration test may opt in.
    allow_qr_network: bool,
    /// Consumed once: forces the next QR token export to fail, so tests exercise
    /// the export/phone-fallback path deterministically without reaching Telegram.
    export_err: Option<UiError>,
}

/// The old name of the manager, kept so the command wrappers (and their
/// `State<'_, Telegram>` signatures) read exactly as before.
pub type Telegram = Accounts;

/// `<data_dir>/accounts/<slot>/` — every account's home on disk.
pub fn account_dir(data_dir: &Path, slot: &str) -> PathBuf {
    data_dir.join(ACCOUNTS_DIR).join(slot)
}

/// Refreshes an existing account tree's authorization from a fresh scratch
/// login WITHOUT touching its cached messages, dialogs, pins, receipts or
/// preserved media: re-adopting an expired session must not lose that data.
/// Only the session's DC/auth tables move; the existing sync state stays.
fn merge_session(scratch: &Path, existing: &Path) -> Result<(), UiError> {
    let existing_db = existing.join(DB_FILE);
    let mut conn = rusqlite::Connection::open_with_flags(
        &existing_db,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE,
    )
    .map_err(UiError::internal)?;
    crate::store::ensure_migrated(&mut conn).map_err(UiError::internal)?;
    let scratch_db = scratch.join(DB_FILE).display().to_string().replace('\'', "''");
    conn.execute_batch(&format!("ATTACH DATABASE '{scratch_db}' AS scratch;"))
        .map_err(UiError::internal)?;
    // The scratch login must actually carry an authorization, or merging
    // would wipe the existing one for nothing.
    let has_auth: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM scratch.dc_option WHERE auth_key IS NOT NULL",
            [],
            |row| row.get(0),
        )
        .map_err(UiError::internal)?;
    if has_auth == 0 {
        let _ = conn.execute_batch("DETACH DATABASE scratch;");
        return Err(UiError::internal("the fresh login carries no authorization"));
    }
    let result = (|| -> rusqlite::Result<()> {
        let tx = conn.unchecked_transaction()?;
        tx.execute_batch(
            "DELETE FROM main.dc_home;
             INSERT INTO main.dc_home SELECT * FROM scratch.dc_home;
             DELETE FROM main.dc_option;
             INSERT INTO main.dc_option SELECT * FROM scratch.dc_option;
             INSERT OR IGNORE INTO main.peer_info SELECT * FROM scratch.peer_info;",
        )?;
        tx.commit()
    })();
    let _ = conn.execute_batch("DETACH DATABASE scratch;");
    result.map_err(UiError::internal)?;
    Ok(())
}

fn is_retryable_rename_err(err: &std::io::Error) -> bool {
    err.kind() == std::io::ErrorKind::PermissionDenied
        || matches!(err.raw_os_error(), Some(5 | 32 | 33))
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> std::io::Result<()> {
    let mut dir = std::fs::DirBuilder::new();
    dir.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        dir.mode(0o700);
    }
    match std::fs::symlink_metadata(dst) {
        Ok(meta) if !is_link(&meta) && meta.is_dir() => {}
        Ok(_) => return Err(std::io::ErrorKind::AlreadyExists.into()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => dir.create(dst)?,
        Err(err) => return Err(err),
    }
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let src_path = entry.path();
        let meta = std::fs::symlink_metadata(&src_path)?;
        if is_link(&meta) {
            continue;
        }
        let dst_path = dst.join(entry.file_name());
        if meta.is_dir() {
            copy_dir_recursive(&src_path, &dst_path)?;
        } else if meta.is_file() {
            let mut input = std::fs::File::open(&src_path)?;
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut output = match options.open(&dst_path) {
                Ok(file) => file,
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                    let existing = std::fs::symlink_metadata(&dst_path)?;
                    if !existing.is_file() || is_link(&existing) {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::AlreadyExists,
                            format!("refusing to overwrite non-regular file at {}", dst_path.display()),
                        ));
                    }
                    std::fs::remove_file(&dst_path)?;
                    options.open(&dst_path)?
                }
                Err(err) => return Err(err),
            };
            std::io::copy(&mut input, &mut output)?;
            output.sync_all()?;
        }
    }
    Ok(())
}

fn copy_dir_files_staged(from: &Path, to: &Path) -> std::io::Result<()> {
    let parent = to
        .parent()
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "missing account parent"))?;
    let to_name = to.file_name().and_then(|n| n.to_str()).unwrap_or("slot");
    let staging = parent.join(format!("{PENDING_PREFIX}adopting-{to_name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&staging);
    if let Err(err) = copy_dir_recursive(from, &staging) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(err);
    }
    if let Err(err) = std::fs::rename(&staging, to) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(err);
    }
    if std::fs::remove_dir_all(from).is_err() {
        if let Ok(entries) = std::fs::read_dir(from) {
            for entry in entries.flatten() {
                let _ = std::fs::remove_file(entry.path());
            }
        }
        let _ = std::fs::remove_dir(from);
    }
    Ok(())
}

/// Renames an adopted scratch directory into place, retrying briefly on Windows
/// transient sharing/access-denied locks (Defender/indexer/SQLite flush) and
/// falling back to a staged copy when a handle holds only the directory lock.
async fn move_account_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    const BACKOFF_MS: [u64; 8] = [25, 50, 75, 100, 150, 200, 250, 300];
    let mut attempt = 0usize;
    loop {
        match tokio::fs::rename(from, to).await {
            Ok(()) => return Ok(()),
            Err(err) if is_retryable_rename_err(&err) && attempt < BACKOFF_MS.len() => {
                tokio::time::sleep(Duration::from_millis(BACKOFF_MS[attempt])).await;
                attempt += 1;
            }
            Err(err) if is_retryable_rename_err(&err) => {
                tracing::warn!(
                    "rename {} -> {} blocked ({err}); falling back to staged copy",
                    from.display(),
                    to.display()
                );
                let from_owned = from.to_path_buf();
                let to_owned = to.to_path_buf();
                return tauri::async_runtime::spawn_blocking(move || {
                    copy_dir_files_staged(&from_owned, &to_owned)
                })
                .await
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            }
            Err(err) => return Err(err),
        }
    }
}

/// `<cache_dir>/media/<slot>/…` — an account's pictures, inside the asset
/// scope the WebView already serves.
pub fn media_dir(cache_dir: &Path, slot: &str) -> PathBuf {
    cache_dir.join(slot)
}

/// A slot is a single path component (an account dir name): a numeric user
/// id, the first-run "0", or a "pending-<n>" scratch. Reject anything that
/// could escape the accounts/media root — separators, "..", absolute paths —
/// so a hostile slot can never turn an erase into an arbitrary delete.
pub(crate) fn validate_slot(slot: &str) -> Result<(), UiError> {
    if slot.is_empty()
        || !slot
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(UiError::new("SLOT_INVALID", "invalid account slot"));
    }
    Ok(())
}

/// True for symlinks AND Windows junctions/reparse points. Neither may be
/// descended into: the target lives outside the tree we are allowed to touch,
/// and a cyclic junction would recurse forever. `is_symlink()` alone misses
/// junctions on Windows (their file type is a plain directory), so the reparse
/// attribute is checked too (A-M13).
pub(crate) fn is_link(meta: &std::fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

/// Erases an account tree only when it is a real direct child of `root`:
/// a symlink/junction is unlinked (never followed to its target), and a path
/// that canonicalizes outside the root is refused. Defense in depth behind
/// validate_slot.
fn erase_account_dir(dir: &Path, root: &Path) -> Result<(), UiError> {
    let meta = match std::fs::symlink_metadata(dir) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err.into()),
    };
    // A-M13: unlink junctions as well as symlinks. canonicalize() follows a
    // junction to its target, so the parent check below would refuse it and
    // fail closed — blocking logout. Unlinking the reparse point itself never
    // touches the external target.
    if is_link(&meta) {
        return match std::fs::remove_file(dir) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => match std::fs::remove_dir(dir) {
                Err(err) if err.kind() != std::io::ErrorKind::NotFound => Err(err.into()),
                _ => Ok(()),
            },
        };
    }
    let canon = dir.canonicalize().map_err(UiError::internal)?;
    let root_canon = root.canonicalize().map_err(UiError::internal)?;
    if canon.parent() != Some(root_canon.as_path()) {
        return Err(UiError::new("SLOT_INVALID", "account path escapes its root"));
    }
    for attempt in 0..6 {
        match std::fs::remove_dir_all(dir) {
            Ok(()) => return Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(err) if attempt < 5 => {
                // Brief retry for Windows SQLite/WAL handles finishing their drop.
                let _ = err;
                std::thread::sleep(std::time::Duration::from_millis(40));
            }
            Err(err) => return Err(err.into()),
        }
    }
    Ok(())
}

/// Moves a pre-multi-account install (a flat `project_alpha.db` and a flat media
/// tree under the cache) into `accounts/<self id>/`, keeping the session, and
/// returns the slot it landed in. `None`: nothing to move (fresh install or
/// an already-migrated one — the legacy file no longer exists).
///
/// The self id comes from the session's own `peer_info` row; a database too
/// damaged to read falls back to slot "0" rather than losing the data.
pub fn migrate_legacy_layout(data_dir: &Path, cache_dir: &Path) -> Result<Option<String>, UiError> {
    let legacy = data_dir.join(DB_FILE);
    if !legacy.is_file() {
        return Ok(None);
    }

    // Reading the id opens the database; the handle is dropped before any
    // rename, because Windows refuses to move what somebody still holds.
    let id = store::open(&legacy)
        .ok()
        .and_then(|db| {
            let id = db
                .lock()
                .ok()
                .and_then(|conn| {
                    conn.query_row(
                        "SELECT peer_id FROM peer_info WHERE subtype & 1 LIMIT 1",
                        [],
                        |row| row.get::<_, i64>(0),
                    )
                    .ok()
                });
            drop(db);
            id
        })
        .unwrap_or(0);
    let slot = id.to_string();

    let home = account_dir(data_dir, &slot);
    if home.exists() {
        // Never overwrite an account or a prior backup: the legacy file steps aside
        // along with its WAL/SHM sidecars using a non-clobbering archive name.
        let base_free = |candidate: &str| {
            !data_dir.join(candidate).exists()
                && !data_dir.join(format!("{candidate}-wal")).exists()
                && !data_dir.join(format!("{candidate}-shm")).exists()
        };
        let base_name = if base_free(&format!("{DB_FILE}.legacy")) {
            format!("{DB_FILE}.legacy")
        } else {
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let mut chosen = format!("{DB_FILE}.legacy.{ts}");
            let mut seq = 1u32;
            while !base_free(&chosen) {
                chosen = format!("{DB_FILE}.legacy.{ts}.{seq}");
                seq = seq.saturating_add(1);
            }
            chosen
        };
        let dest_legacy = data_dir.join(&base_name);
        std::fs::rename(&legacy, &dest_legacy)?;
        let mut moved_sidecars: Vec<(PathBuf, PathBuf)> = Vec::new();
        for suffix in ["-wal", "-shm"] {
            let sidecar = data_dir.join(format!("{DB_FILE}{suffix}"));
            if sidecar.exists() {
                let dest_sidecar = data_dir.join(format!("{base_name}{suffix}"));
                if let Err(err) = std::fs::rename(&sidecar, &dest_sidecar) {
                    for (src_sc, dst_sc) in moved_sidecars.into_iter().rev() {
                        let _ = std::fs::rename(dst_sc, src_sc);
                    }
                    let _ = std::fs::rename(&dest_legacy, &legacy);
                    return Err(err.into());
                }
                moved_sidecars.push((sidecar, dest_sidecar));
            }
        }
        return Ok(None);
    }
    std::fs::create_dir_all(&home)?;
    let dest_db = home.join(DB_FILE);
    std::fs::rename(&legacy, &dest_db)?;
    let mut moved_sidecars: Vec<(PathBuf, PathBuf)> = Vec::new();
    for suffix in ["-wal", "-shm"] {
        let sidecar = data_dir.join(format!("{DB_FILE}{suffix}"));
        if sidecar.exists() {
            let dest_sidecar = home.join(format!("{DB_FILE}{suffix}"));
            if let Err(err) = std::fs::rename(&sidecar, &dest_sidecar) {
                for (src_sc, dst_sc) in moved_sidecars.into_iter().rev() {
                    let _ = std::fs::rename(dst_sc, src_sc);
                }
                let _ = std::fs::rename(&dest_db, &legacy);
                let _ = std::fs::remove_dir(&home);
                return Err(err.into());
            }
            moved_sidecars.push((sidecar, dest_sidecar));
        }
    }
    // The name is only known after the next sign-in check; a minimal file
    // keeps the slot listed until then.
    if read_account_file(&home).is_none() {
        write_account_file(
            &home,
            &AccountFile {
                id,
                name: String::new(),
                username: None,
                phone: None,
                photo_id: None,
            },
        )?;
    }

    // The flat media tree becomes the account's subtree, same volume, so one
    // rename is both enough and instant. Only when it has not been split
    // already: the migrated layout has the known account dirs (777, 0, …)
    // and pending-* under the root, while the flat one has anything else.
    let slot_media = cache_dir.join(&slot);
    if !slot_media.exists() && cache_dir.is_dir() {
        let is_account_dir = |name: &str| name.parse::<i64>().is_ok() || name.starts_with(PENDING_PREFIX);
        let flat_leftovers = std::fs::read_dir(cache_dir)
            .map(|entries| {
                entries
                    .filter_map(Result::ok)
                    .filter_map(|entry| entry.file_name().into_string().ok())
                    .any(|name| !is_account_dir(&name))
            })
            .unwrap_or(false);
        if flat_leftovers {
            let staging = cache_dir.with_extension("moving");
            let _ = std::fs::remove_dir_all(&staging);
            std::fs::rename(cache_dir, &staging)?;
            // Create only the parent `cache_dir`; creating `slot_media` first
            // makes `rename(&staging, &slot_media)` fail on Windows with
            // ERROR_ALREADY_EXISTS (os error 183).
            std::fs::create_dir_all(cache_dir)?;
            let moved = std::fs::rename(&staging, &slot_media);
            if moved.is_err() {
                // Put it back rather than leave the cache in two halves.
                let _ = std::fs::remove_dir(cache_dir);
                let _ = std::fs::rename(&staging, cache_dir);
            }
        }
    }

    Ok(Some(slot))
}

/// Reads `account.json` from an account directory, if it is intact.
fn read_account_file(home: &Path) -> Option<AccountFile> {
    let raw = std::fs::read(home.join(ACCOUNT_FILE)).ok()?;
    serde_json::from_slice(&raw).ok()
}

fn write_account_file(home: &Path, account: &AccountFile) -> Result<(), UiError> {
    let raw = serde_json::to_vec_pretty(account).map_err(UiError::internal)?;
    // B9: atomic + private replacement (temp file beside the destination, flushed
    // and renamed) so a crash mid-write can never leave a truncated account.json
    // that would silently drop the slot from the drawer. write_private_json also
    // creates the directory.
    config::write_private_json(&home.join(ACCOUNT_FILE), &raw).map_err(UiError::from)
}

async fn write_account_file_async(home: PathBuf, account: AccountFile) -> Result<(), UiError> {
    tauri::async_runtime::spawn_blocking(move || write_account_file(&home, &account))
        .await
        .map_err(UiError::internal)?
}

/// B9: account.json is missing or corrupt. Recover a minimal identity so the
/// slot stays in the drawer instead of silently vanishing. Prefer the self id
/// cached in the session's `peer_info`; fall back to the slot name (adopted slots
/// ARE the user id). The placeholder name is repaired by the next `fetch_me`.
/// Returns None only when neither source yields an id.
///
/// F-5: only a REAL session may resurrect a slot — a database carrying an auth
/// key or the self peer. A scratch/empty numeric dir (the first-run "0" left by
/// an abandoned login, a stray empty folder) is not an account and must not be
/// listed just because its name parses as a number.
fn fallback_account_file(home: &Path, slot: &str) -> Option<AccountFile> {
    let id = match self_id_from_peer_info(home) {
        Some(id) => id,
        None => {
            if !db_has_auth_key(home) {
                return None;
            }
            // Real Telegram user ids are positive; the first-run scratch "0"
            // (which can hold a QR-export auth key) is not an account (#2).
            slot.parse::<i64>().ok().filter(|id| *id > 0)?
        }
    };
    Some(AccountFile {
        id,
        name: format!("Account {id}"),
        username: None,
        phone: None,
        photo_id: None,
    })
}

/// Reads the cached identity without putting SQLite open/query work on an
/// async runtime worker. The caller can safely use this after a failed network
/// probe while another account operation is waiting on the same executor.
async fn read_account_file_with_fallback_async(
    home: PathBuf,
    slot: String,
) -> Option<AccountFile> {
    tokio::task::spawn_blocking(move || {
        read_account_file(&home).or_else(|| fallback_account_file(&home, &slot))
    })
    .await
    .ok()
    .flatten()
}

/// Whether the session database carries an authorization key (read-only, no
/// CREATE, no migration). Shared by the B9 identity fallback's F-5 gate and
/// the lazy-account eligibility check.
fn db_has_auth_key(home: &Path) -> bool {
    let Ok(db) = store::open_light(home.join(DB_FILE)) else {
        return false;
    };
    let Ok(conn) = db.lock() else {
        return false;
    };
    conn.query_row(
        "SELECT COUNT(*) FROM dc_option WHERE auth_key IS NOT NULL",
        [],
        |row| row.get::<_, i64>(0),
    )
    .map(|count| count > 0)
    .unwrap_or(false)
}

/// The self user's bare id from the session's `peer_info` (read-only, no CREATE).
/// The self peer is flagged with subtype bit 1 (USER_SELF in store::session).
fn self_id_from_peer_info(home: &Path) -> Option<i64> {
    let db = store::open_light(home.join(DB_FILE)).ok()?;
    let conn = db.lock().ok()?;
    conn.query_row(
        "SELECT peer_id FROM peer_info WHERE subtype & 1 LIMIT 1",
        [],
        |row| row.get::<_, i64>(0),
    )
    .ok()
}

/// The first free `pending-<n>`: one login at a time, but a crashed run may
/// have left `pending-1` behind.
fn next_pending(data_dir: &Path) -> Result<String, UiError> {
    let accounts = data_dir.join(ACCOUNTS_DIR);
    std::fs::create_dir_all(&accounts)?;
    for n in 1.. {
        let slot = format!("{PENDING_PREFIX}{n}");
        if !account_dir(data_dir, &slot).exists() {
            return Ok(slot);
        }
    }
    Err(UiError::internal("no free pending slot"))
}

fn wrong_stage() -> UiError {
    UiError::new("WRONG_STAGE", "this login step is no longer pending")
}

fn base64_url_encode(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Renders the login token as an SVG QR code the user can scan with the
/// official Telegram app. The SVG is generated once and kept small.
fn qr_svg(token: &str) -> Result<String, UiError> {
    let code = QrCode::new(token.as_bytes()).map_err(|e| UiError::internal(e.to_string()))?;
    let raw = code
        .render::<svg_render::Color>()
        .min_dimensions(256, 256)
        .max_dimensions(256, 256)
        .build();
    // `qrcode`'s SVG renderer prepends `<?xml version="1.0" standalone="yes"?>`.
    // Strip any leading XML prolog so the frontend receives a bare `<svg ...>` document.
    let trimmed = raw.trim_start();
    if let Some(svg_idx) = trimmed.find("<svg") {
        Ok(trimmed[svg_idx..].to_owned())
    } else {
        Ok(raw)
    }
}

fn is_valid_hex_color(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    bytes.len() == 7 && bytes[0] == b'#' && bytes[1..].iter().all(u8::is_ascii_hexdigit)
}

/// Validates a Telegram `@username` and renders a bare `<svg ...>` QR code
/// for `https://t.me/<username>` with strict `#rrggbb` foreground/background colors.
pub fn render_username_qr(
    username: &str,
    dark_hex: Option<&str>,
    light_hex: Option<&str>,
) -> Result<String, UiError> {
    let clean = username.trim().strip_prefix('@').unwrap_or(username.trim());
    let valid_user = (3..=64).contains(&clean.len())
        && clean
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_');
    if !valid_user {
        return Err(UiError::new(
            "INVALID_USERNAME",
            "Username must be 3-64 characters (letters, digits, underscore)",
        ));
    }
    let dark = dark_hex.map(str::trim).filter(|s| !s.is_empty()).unwrap_or("#0f172a");
    let light = light_hex.map(str::trim).filter(|s| !s.is_empty()).unwrap_or("#ffffff");
    if !is_valid_hex_color(dark) || !is_valid_hex_color(light) {
        return Err(UiError::new(
            "INVALID_COLOR",
            "QR colors must use #rrggbb hex format",
        ));
    }
    let url = format!("https://t.me/{clean}");
    let code = QrCode::new(url.as_bytes()).map_err(|e| UiError::internal(e.to_string()))?;
    let raw = code
        .render::<svg_render::Color>()
        .min_dimensions(280, 280)
        .max_dimensions(280, 280)
        .dark_color(svg_render::Color(dark))
        .light_color(svg_render::Color(light))
        .build();
    let trimmed = raw.trim_start();
    if let Some(svg_idx) = trimmed.find("<svg") {
        Ok(trimmed[svg_idx..].to_owned())
    } else {
        Ok(raw)
    }
}

/// Interactive login round-trips run while the manager lock is held, and
/// grammers puts no timeout on connect/RPC: a proxy that accepts TCP but never
/// finishes the SOCKS handshake would freeze every command queued behind the
/// lock (the QR is the automatic first screen, so it hangs "by itself"). Bound
/// each such call and surface a timeout as a retryable network error instead.
const LOGIN_RPC_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);

/// Minimum gap between AUTOMATIC QR re-exports of one slot. Bounds the churn
/// when the local clock runs ahead of the server's `expires` (a dead CMOS
/// battery or a dual-boot timezone offset): without it every 2 s check would
/// replace the token before the user can scan it. A manual refresh ignores it.
const MIN_QR_EXPORT_INTERVAL: std::time::Duration = std::time::Duration::from_secs(15);

async fn with_login_timeout<F, T>(fut: F) -> Result<T, UiError>
where
    F: std::future::Future<Output = Result<T, InvocationError>>,
{
    match tokio::time::timeout(LOGIN_RPC_TIMEOUT, fut).await {
        Ok(result) => result.map_err(UiError::from),
        Err(_) => Err(UiError::new(
            "NETWORK",
            "Telegram did not respond in time; check the network or proxy",
        )),
    }
}

/// The QR poll loop's decision for one `auth.exportLoginToken` or migrated
/// `auth.importLoginToken` result. Pure so the table is unit-testable without a
/// network seam; the loop itself owns the sleep / generation / session side
/// effects.
enum PollStep {
    /// Scan confirmed — `Success`, or 2FA's `SESSION_PASSWORD_NEEDED` (the
    /// session holds an auth key; `current_for` asks for the password).
    Confirmed,
    /// The account lives on another DC: poll the migrated token there.
    Migrate { dc_id: i32, token: Vec<u8> },
    /// Still waiting for the user to scan; carries the token Telegram returned
    /// so home-DC polling detects server-side token rotation.
    Waiting(Vec<u8>),
    /// Token expired/replaced or key unregistered: stop, the window re-exports.
    Stop,
    /// Transient network/flood error: retry next tick (optional flood seconds).
    Retry(Option<u32>),
}

fn poll_step(result: Result<tl::enums::auth::LoginToken, InvocationError>) -> PollStep {
    match result {
        Ok(tl::enums::auth::LoginToken::Success(_)) => PollStep::Confirmed,
        Ok(tl::enums::auth::LoginToken::MigrateTo(migrate)) => PollStep::Migrate {
            dc_id: migrate.dc_id,
            token: migrate.token,
        },
        Ok(tl::enums::auth::LoginToken::Token(login)) => PollStep::Waiting(login.token),
        // The scan was confirmed but the account has a cloud password (2FA):
        // Telegram answers with SESSION_PASSWORD_NEEDED rather than Success.
        // Matched by name, before the generic 400/401 stops below.
        Err(InvocationError::Rpc(err)) if err.name == "SESSION_PASSWORD_NEEDED" => {
            PollStep::Confirmed
        }
        Err(InvocationError::Rpc(err)) if err.code == 400 => PollStep::Stop,
        Err(InvocationError::Rpc(err)) if err.code == 401 => PollStep::Stop,
        // The connection was torn down (sign-out, forgotten account): the pool
        // runner is gone, so every later poll would just fail and sleep forever.
        Err(InvocationError::Dropped(_)) => PollStep::Stop,
        Err(InvocationError::Rpc(err)) if err.code == 420 => PollStep::Retry(err.value),
        // Io/timeout/InvalidDc = transient.
        _ => PollStep::Retry(None),
    }
}

/// Watches for the QR scan: polls `auth.exportLoginToken` on the home DC (or
/// `auth.importLoginToken` after a `MigrateTo` redirect) and, once Telegram
/// confirms it, flips `scanned` and notifies the window immediately. A scan of
/// an account with a cloud password (2FA) is confirmed with the RPC error
/// `SESSION_PASSWORD_NEEDED` instead of `Success` — that also flips `scanned`,
/// and `current_for` then asks for the password.
#[allow(clippy::too_many_arguments)]
async fn qr_poll_loop(
    client: Client,
    api_id: i32,
    api_hash: String,
    initial_token: Vec<u8>,
    session: Arc<SqliteSession>,
    scanned: Arc<std::sync::atomic::AtomicBool>,
    qr_generation: Arc<std::sync::atomic::AtomicU64>,
    qr_dead: Arc<std::sync::atomic::AtomicU64>,
    generation: u64,
    app: Option<tauri::AppHandle>,
) {
    // Bound DC redirects so a misbehaving server cannot loop the poller forever
    // (mirrors the export-side limit in `start_qr_login`).
    let mut migrations = 0;
    let mut migrated_token: Option<Vec<u8>> = None;
    let mut migrated_dc: Option<i32> = None;
    let mut delay = Duration::from_secs(1);
    loop {
        if !delay.is_zero() {
            tokio::time::sleep(delay).await;
        }
        delay = Duration::from_secs(1);
        // A newer login replaced this one (fresh export, phone fallback,
        // forgotten account): quit before touching the network again.
        if generation != qr_generation.load(std::sync::atomic::Ordering::Relaxed) {
            return;
        }
        let timed = if let Some(ref token) = migrated_token {
            let req = tl::functions::auth::ImportLoginToken {
                token: token.clone(),
            };
            if let Some(dc_id) = migrated_dc {
                tokio::time::timeout(LOGIN_RPC_TIMEOUT, client.invoke_in_dc(dc_id, &req)).await
            } else {
                tokio::time::timeout(LOGIN_RPC_TIMEOUT, client.invoke(&req)).await
            }
        } else {
            tokio::time::timeout(
                LOGIN_RPC_TIMEOUT,
                client.invoke(&tl::functions::auth::ExportLoginToken {
                    api_id,
                    api_hash: api_hash.clone(),
                    except_ids: Vec::new(),
                }),
            )
            .await
        };
        let Ok(result) = timed else {
            // Timed out: treat as transient network failure and retry.
            continue;
        };
        match poll_step(result) {
            PollStep::Confirmed => break,
            PollStep::Migrate {
                dc_id,
                token: migrated,
            } => {
                if migrations >= 2 {
                    if generation == qr_generation.load(std::sync::atomic::Ordering::Relaxed) {
                        let _ = qr_dead.try_update(
                            std::sync::atomic::Ordering::Relaxed,
                            std::sync::atomic::Ordering::Relaxed,
                            |dead| (dead == u64::MAX || dead < generation).then_some(generation),
                        );
                    }
                    return;
                }
                migrations += 1;
                // Check generation before mutating the session home DC.
                if generation != qr_generation.load(std::sync::atomic::Ordering::Relaxed) {
                    return;
                }
                let _ = session.set_home_dc_id(dc_id).await;
                migrated_dc = Some(dc_id);
                migrated_token = Some(migrated);
                // Immediately import on the migrated DC without sleeping 1 s.
                delay = Duration::ZERO;
                continue;
            }
            PollStep::Waiting(returned_token) => {
                if migrated_token.is_none() && returned_token != initial_token {
                    // Server rotated past the displayed QR; wake check_qr to refresh.
                    if generation == qr_generation.load(std::sync::atomic::Ordering::Relaxed) {
                        let _ = qr_dead.try_update(
                            std::sync::atomic::Ordering::Relaxed,
                            std::sync::atomic::Ordering::Relaxed,
                            |dead| (dead == u64::MAX || dead < generation).then_some(generation),
                        );
                    }
                    return;
                }
                continue;
            }
            PollStep::Stop => {
                // The token is dead server-side. Signal it so `current_for`
                // re-exports even when the local clock still thinks it is valid.
                if generation == qr_generation.load(std::sync::atomic::Ordering::Relaxed) {
                    let _ = qr_dead.try_update(
                            std::sync::atomic::Ordering::Relaxed,
                            std::sync::atomic::Ordering::Relaxed,
                            |dead| (dead == u64::MAX || dead < generation).then_some(generation),
                        );
                }
                return;
            }
            PollStep::Retry(wait_secs) => {
                if let Some(secs) = wait_secs {
                    for _ in 0..secs.max(1) {
                        if generation != qr_generation.load(std::sync::atomic::Ordering::Relaxed) {
                            return;
                        }
                        tokio::time::sleep(Duration::from_secs(1)).await;
                    }
                    delay = Duration::ZERO;
                }
                continue;
            }
        }
    }
    // The login may have been replaced while the poll was in flight: this stale
    // poller must not claim the scan for a login nobody watches.
    if generation != qr_generation.load(std::sync::atomic::Ordering::Relaxed) {
        return;
    }
    scanned.store(true, std::sync::atomic::Ordering::Relaxed);
    if let Some(app) = app {
        use tauri::Emitter;
        let _ = app.emit("project_alpha:qr-scanned", ());
    }
}

/// Stands in for the unread callback when no app handle exists (tests).
fn noop() {}

struct AbortOnDrop(tokio::task::AbortHandle);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// A supervised task handle whose `stop()` aborts the INNER future and awaits
/// its completion before returning, guaranteeing all captured handles (`Client`,
/// `SqliteSession`, `Db`) are dropped before a Windows rename/erase.
struct ManagedTask {
    outer: JoinHandle<()>,
    inner_abort: tokio::task::AbortHandle,
    stopping: Arc<std::sync::atomic::AtomicBool>,
}

impl ManagedTask {
    async fn stop(self) {
        self.stopping.store(true, std::sync::atomic::Ordering::Relaxed);
        self.inner_abort.abort();
        let _ = self.outer.await;
    }
}

fn spawn_managed<F>(name: &'static str, fut: F) -> ManagedTask
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    let inner = async_runtime::spawn(fut);
    let inner_abort = inner.inner().abort_handle();
    let guard_abort = inner_abort.clone();
    let stopping = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let stopping_outer = Arc::clone(&stopping);
    let outer = async_runtime::spawn(async move {
        let _guard = AbortOnDrop(guard_abort);
        if let Err(err) = inner.await {
            if !stopping_outer.load(std::sync::atomic::Ordering::Relaxed) {
                tracing::error!("spawned task \"{name}\" died: {err}");
            }
        }
    });
    ManagedTask {
        outer,
        inner_abort,
        stopping,
    }
}

/// Spawns a task whose death is LOGGED instead of vanishing with a dropped
/// JoinHandle: a panic in a bare `spawn` is silent unless someone awaits
/// the handle, and nobody awaits fire-and-forget tasks. The wrapper awaits
/// the real task and reports a JoinError (panic or cancellation) through
/// tracing. The abort guard keeps teardown semantics intact: aborting the
/// wrapper's handle aborts the inner task too, exactly like a plain spawn.
pub(crate) fn spawn_logged<F>(name: &'static str, fut: F) -> JoinHandle<()>
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    async_runtime::spawn(async move {
        let inner = async_runtime::spawn(fut);
        let _guard = AbortOnDrop(inner.inner().abort_handle());
        if let Err(err) = inner.await {
            tracing::error!("spawned task \"{name}\" died: {err}");
        }
    })
}

struct LogoutEntry {
    generation: u64,
    holders: usize,
    done: Arc<tokio::sync::Notify>,
    outcome: Arc<std::sync::Mutex<Option<Result<(), UiError>>>>,
}

/// Keeps an account's identity and logout state stable while a blocking write
/// commits. A lifecycle bump or logout start waits until the guarded work ends.
#[derive(Clone)]
pub(crate) struct SlotGenerationGuard {
    lifecycle: Arc<RwLock<HashMap<String, u64>>>,
    logging_out: Arc<std::sync::Mutex<HashMap<String, LogoutEntry>>>,
    slot: String,
    generation: u64,
}

impl SlotGenerationGuard {
    pub(crate) fn run_if_current<T>(&self, run: impl FnOnce() -> T) -> Option<T> {
        let lifecycle = self.lifecycle.read();
        if lifecycle.get(&self.slot).copied().unwrap_or(0) != self.generation {
            return None;
        }
        let logging_out = self
            .logging_out
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if logging_out
            .get(&self.slot)
            .is_some_and(|entry| entry.generation == self.generation)
        {
            return None;
        }
        Some(run())
    }
}

enum LogoutRole<'a> {
    Leader {
        outcome: Arc<std::sync::Mutex<Option<Result<(), UiError>>>>,
        guard: LoggingOutGuard<'a>,
    },
    Waiter {
        done: Arc<tokio::sync::Notify>,
        outcome: Arc<std::sync::Mutex<Option<Result<(), UiError>>>>,
        guard: LoggingOutGuard<'a>,
    },
}

/// Clears a slot's logout marker when the active leader finishes or drops,
/// while decrements from cancelled waiters never clear the active leader's
/// marker.
struct LoggingOutGuard<'a> {
    tg: &'a Accounts,
    slot: &'a str,
    generation: u64,
    is_leader: bool,
    done: Arc<tokio::sync::Notify>,
}

impl Drop for LoggingOutGuard<'_> {
    fn drop(&mut self) {
        let should_notify = {
            let mut map = self
                .tg
                .logging_out
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let mut removed = false;
            if let Some(entry) = map.get_mut(self.slot) {
                if entry.generation == self.generation && Arc::ptr_eq(&entry.done, &self.done) {
                    entry.holders = entry.holders.saturating_sub(1);
                    if self.is_leader || entry.holders == 0 {
                        map.remove(self.slot);
                        removed = true;
                    }
                }
            }
            self.is_leader || removed
        };
        if should_notify {
            self.done.notify_waiters();
        }
    }
}

/// Decides whether proxy rotation should switch to `best_ping` given the
/// currently active proxy's RTT (`active_ping`). Auto-rotation enforces
/// >30ms AND >30% hysteresis to prevent flapping on minor jitter.
fn should_switch_proxy(active_ping: Option<i32>, best_ping: i32, force: bool) -> bool {
    let Some(cur_ms) = active_ping else {
        return true;
    };
    if force {
        return best_ping < cur_ms;
    }
    i64::from(best_ping) + 30 < i64::from(cur_ms)
        && i64::from(best_ping) * 10 < i64::from(cur_ms) * 7
}

impl Accounts {
    pub fn new(config_dir: PathBuf, data_dir: PathBuf, cache_dir: PathBuf) -> Self {
        // The user's saved keys win; when no config.json exists, built-in
        // defaults kick in so a fresh install shows the QR code immediately.
        // A corrupt/unreadable config.json refuses the default fallback so a
        // broken custom config never silently swaps the user's API keys.
        let keys = match config::load_keys_status(&config_dir) {
            config::LoadedKeys::Found(keys) => Some(keys),
            config::LoadedKeys::Missing => Some(config::default_keys()),
            config::LoadedKeys::Corrupt => None,
        };
        let settings = Arc::new(Settings::new(config_dir.clone()));
        let net = Arc::new(crate::net::NetManager::new());
        let security = Arc::new(crate::security::SecurityStore::new(config_dir.clone()));
        let media_marker_root = data_dir.join(ACCOUNTS_DIR);
        Self {
            config_dir,
            data_dir,
            cache_dir,
            inner: Mutex::new(Inner {
                keys,
                accounts: HashMap::new(),
                active: String::new(),
                adding: None,
                unread_checked: None,
                lazy: std::collections::HashSet::new(),
                lazy_unread_cache: HashMap::new(),
                qr_task: None,
                qr_slot: None,
                qr_exported_at: HashMap::new(),
            }),
            app: OnceLock::new(),
            window_channel: FastMutex::new(None),
            dialog_cursor: std::sync::Mutex::new(std::collections::HashMap::new()),
            local_db_locks: std::sync::Mutex::new(HashMap::new()),
            reaction_state: RwLock::new(HashMap::new()),
            reaction_cache_epoch: std::sync::atomic::AtomicU64::new(0),
            dialog_generation: std::sync::atomic::AtomicU64::new(0),
            thumb_downloads: Arc::new(Semaphore::new(PARALLEL_THUMBS)),
            file_downloads: Arc::new(Semaphore::new(PARALLEL_FILES)),
            message_cache: crate::media_cache::Registry::with_marker_root(media_marker_root),
            storage_breakdowns: Default::default(),
            offline_warmup: Default::default(),
            thumb_preloads: crate::warmup::Preloads::new(),
            thumbnail_writes: Default::default(),
            album_saves: Arc::new(Semaphore::new(PARALLEL_ALBUM_SAVES)),
            uploads: Default::default(),
            image_batches: Arc::new(std::sync::Mutex::new(HashMap::new())),
            media_flights: std::sync::Mutex::new(HashMap::new()),
            emoji_batches: Arc::new(std::sync::Mutex::new(HashMap::new())),
            file_flights: std::sync::Mutex::new(HashMap::new()),
            file_viewers: FastMutex::new(FxHashMap::default()),
            settings,
            net,
            security,
            qr_generation: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            qr_dead: Arc::new(std::sync::atomic::AtomicU64::new(u64::MAX)),
            unread_trailing: UnreadRetry::default(),
            unread_sweep_seq: std::sync::atomic::AtomicU64::new(0),
            offline_pending: std::sync::Mutex::new(HashMap::new()),
            connect_retrying: Arc::new(std::sync::Mutex::new(std::collections::HashSet::new())),
            slot_lifecycle: Arc::new(RwLock::new(HashMap::new())),
            logging_out: Arc::new(std::sync::Mutex::new(HashMap::new())),
            connection_seq: std::sync::atomic::AtomicU64::new(0),
            desired_active_view: RwLock::new(crate::updates::ActiveView::default()),
            reconnect_lock: tokio::sync::Mutex::new(()),
            route_syncing: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            route_sync_pending: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            last_proxy_rotation: std::sync::Mutex::new(None),
            #[cfg(test)]
            test_net: std::sync::Mutex::new(TestNet::default()),
            #[cfg(test)]
            reconnect_gate: std::sync::Mutex::new(None),
        }
    }

    /// The tray and the notification plugin need the app handle; set once
    /// from `setup`.
    pub fn set_app(&self, app: tauri::AppHandle) {
        let _ = self.app.set(app);
    }

    /// Connects the accounts found on disk. With `lazyAccounts` ON (opt-in),
    /// only the ACTIVE account is fully connected (live updates, ghost-online,
    /// notifications); the other signed-in accounts stay lazy — no pool, no
    /// update task — and their unread is swept from SQLite by `recompute_unread`
    /// (see the periodic timer in `lib.rs`). An account whose auth cannot be
    /// verified falls back to the old full connect, so nothing about a
    /// missing/broken session changes behavior. With `lazyAccounts` OFF (the
    /// default) no offline session is marked lazy, so EVERY account connects
    /// fully — exactly as before E1.
    pub async fn connect_all(&self) {
        let slots = match self.known_slots_async().await {
            Ok(slots) => slots,
            Err(err) => {
                tracing::error!("could not enumerate account directories: {}", err.message);
                return;
            }
        };
        // `db_has_auth_key` opens and queries each offline session database.
        // Do that before acquiring the async account lock so a slow or corrupt
        // database cannot stall unrelated Telegram operations.
        let lazy_slots = self.lazy_slots_from_disk(&slots).await;
        let Some(app) = self.app.get().cloned() else {
            // No app handle (tests): the sequential path, as before, but only
            // the active account (and any unverifiable one) is connected.
            let mut inner = self.inner.lock().await;
            for slot in &slots {
                self.ensure_account(&mut inner, slot);
            }
            self.pick_active(&mut inner);
            let active = inner.active.clone();
            for slot in &slots {
                let already = inner
                    .accounts
                    .get(slot)
                    .is_some_and(|account| account.connection.is_some());
                if already {
                    continue;
                }
                if *slot == active || !lazy_slots.contains(slot) || !self.lazy_accounts_on() {
                    let _ = self.current_for(&mut inner, slot).await;
                } else {
                    inner.lazy.insert(slot.clone());
                }
            }
            match self.filter_visible_slots_async(slots).await {
                Ok(slots) => updates::set_account_count(slots.len()),
                Err(err) => tracing::warn!("could not refresh visible account count: {}", err.message),
            }
            return;
        };
        // Decide who connects and who stays lazy under the lock, then run the
        // active account's server round-trips outside it so a dead proxy cannot
        // freeze startup.
        let connect_slots = {
            let mut inner = self.inner.lock().await;
            for slot in &slots {
                self.ensure_account(&mut inner, slot);
            }
            self.pick_active(&mut inner);
            let active = inner.active.clone();
            let mut connect = Vec::new();
            for slot in &slots {
                if *slot == active || !lazy_slots.contains(slot) || !self.lazy_accounts_on() {
                    connect.push(slot.clone());
                } else {
                    inner.lazy.insert(slot.clone());
                }
            }
            connect
        };
        let mut tasks = Vec::new();
        for slot in connect_slots {
            let app = app.clone();
            tasks.push(spawn_logged("connect-slot", async move {
                use tauri::Manager;
                if let Some(tg) = app.try_state::<Telegram>() {
                    tg.connect_slot(&slot).await;
                }
            }));
        }
        for task in tasks {
            let _ = task.await;
        }
        let mut inner = self.inner.lock().await;
        self.pick_active(&mut inner);
        match self.filter_visible_slots_async(slots).await {
            Ok(slots) => updates::set_account_count(slots.len()),
            Err(err) => tracing::warn!("could not refresh visible account count: {}", err.message),
        }
    }

    /// E1 is opt-in: lazy demotion only happens when the user turned on
    /// `lazyAccounts`. Off (the default) keeps every account fully live, so
    /// the headline "all accounts ring from the tray" holds without surprises.
    fn lazy_accounts_on(&self) -> bool {
        self.settings.snapshot().lazy_accounts
    }

    /// E1: returns the inactive accounts that can safely stay lazy at startup.
    /// Each must be a normal signed-in account: an identity file beside a
    /// database that actually carries an auth key. Anything missing/unreadable
    /// (no file, no database, no key, a corrupt page) is omitted so the caller
    /// falls back to the old full connect. Read-only, no network, no migration.
    async fn lazy_slots_from_disk(&self, slots: &[String]) -> std::collections::HashSet<String> {
        if !self.lazy_accounts_on() {
            return std::collections::HashSet::new();
        }
        let data_dir = self.data_dir.clone();
        let slots = slots.to_vec();
        tokio::task::spawn_blocking(move || {
            slots
                .into_iter()
                .filter(|slot| {
                    let home = account_dir(&data_dir, slot);
                    read_account_file(&home).is_some() && db_has_auth_key(&home)
                })
                .collect()
        })
        .await
        // If the blocking task failed, keep every account live, preserving the
        // existing fail-safe behavior for an unreadable or incomplete session.
        .unwrap_or_default()
    }

    /// Applies a runtime `lazyAccounts` toggle immediately: enabling demotes
    /// every inactive ready account to lazy; disabling wakes every sleeping
    /// account so background updates and notifications resume without restart.
    pub async fn apply_lazy_accounts_setting(&self, enabled: bool) {
        let known_slots = if enabled {
            Vec::new()
        } else {
            match self.known_slots_async().await {
                Ok(slots) => slots,
                Err(err) => {
                    tracing::warn!("could not enumerate accounts while applying lazy mode: {}", err.message);
                    return;
                }
            }
        };
        let mut inner = self.inner.lock().await;
        // Setting writes run on the blocking pool. An older IPC can resume
        // after a newer choice has already been persisted and applied.
        if self.lazy_accounts_on() != enabled {
            return;
        }
        if enabled {
            let active = inner.active.clone();
            let adding = inner.adding.clone();
            let slots: Vec<String> = inner
                .accounts
                .keys()
                .filter(|slot| *slot != &active && adding.as_deref() != Some(slot.as_str()))
                .cloned()
                .collect();
            for slot in slots {
                self.demote_to_lazy(&mut inner, &slot).await;
            }
            drop(inner);
            self.refresh_unread_async(false).await;
        } else {
            let wake_slots: Vec<String> = {
                let mut wake: Vec<String> = inner.lazy.drain().collect();
                inner.lazy_unread_cache.clear();
                for slot in known_slots {
                    let disconnected = inner
                        .accounts
                        .get(&slot)
                        .is_none_or(|account| account.connection.is_none());
                    if disconnected && !wake.contains(&slot) {
                        wake.push(slot);
                    }
                }
                wake
            };
            drop(inner);
            self.resume_slots(wake_slots).await;
        }
    }

    /// Resume outside the account lock. A slow slot must not delay the others
    /// or prevent an interactive login or a new route from taking precedence.
    async fn resume_slots(&self, slots: Vec<String>) {
        if let Some(app) = self.app.get().cloned() {
            for slot in slots {
                let app = app.clone();
                drop(spawn_logged("resume-slot", async move {
                    use tauri::Manager;
                    if let Some(tg) = app.try_state::<Telegram>() {
                        tg.connect_slot(&slot).await;
                    }
                }));
            }
        } else {
            for slot in slots {
                self.connect_slot(&slot).await;
            }
        }
    }

    /// One account's startup path: prepare the connection under the lock,
    /// ask the server OUTSIDE it, store the result under the lock again.
    /// The interactive path (`current_for`) holds the lock across its
    /// awaits; this one must not, or parallel startup serializes on the
    /// mutex. Login flows are left to `state()` when the window asks.
    async fn connect_slot(&self, slot: &str) -> bool {
        let (slot_generation, registered) = {
            let inner = self.inner.lock().await;
            (self.lifecycle_gen(slot), inner.accounts.contains_key(slot))
        };
        let known_slots = if registered {
            Vec::new()
        } else {
            match self.known_slots_async().await {
                Ok(slots) => slots,
                Err(err) => {
                    tracing::warn!("could not enumerate accounts before connect: {}", err.message);
                    return false;
                }
            }
        };
        let prepared = {
            // A departed or logging-out account (logged out / forgotten while
            // a retry or supervisor waited) must never have its directory or
            // `project_alpha.db` recreated, and a lazy account stays offline until
            // `accounts_switch` promotes it.
            let mut inner = self.inner.lock().await;
            if self.is_logging_out(slot) || inner.lazy.contains(slot) {
                return true;
            }
            if !inner.accounts.contains_key(slot)
                && (self.lifecycle_gen(slot) != slot_generation
                    || !known_slots.iter().any(|known| known == slot))
            {
                return true;
            }
            let dead_half_build = {
                let account = self.ensure_account(&mut inner, slot);
                match &account.connection {
                    Some(connection) => {
                        let mid_login = !matches!(account.login, Login::Idle);
                        // A live account (identity or running update task) or a
                        // login in progress owns its connection: leave it alone.
                        if connection.me.is_some()
                            || connection.update_task.is_some()
                            || mid_login
                        {
                            return true;
                        }
                        // A dead half-build: current_for's fetch_me failed and
                        // left me=None with no update task. Drop it so this retry
                        // rebuilds instead of returning early and stranding the
                        // account offline (the scheduled retry was a no-op).
                        true
                    }
                    None => false,
                }
            };
            if dead_half_build {
                self.disconnect(&mut inner, slot).await;
            }
            match self.connect(&mut inner, slot).await {
                Ok(connection) => Some((
                    connection.client.clone(),
                    Arc::clone(&connection.session),
                    connection.generation,
                )),
                Err(_) => return false,
            }
        };
        let Some((client, session, generation)) = prepared else { return false };
        // Nobody ever logged in here: the window's state() shows the login.
        if !session.has_auth_key() {
            return true;
        }
        let authorized = match self.probe_authorized(&client).await {
            Ok(authorized) => authorized,
            Err(err) if Self::terminal_auth_denial(&err) => false,
            Err(_) => {
                // Offline: serve the cached identity; the update task's
                // supervisor rebuilds the connection when the network returns.
                // F-4: a corrupt/missing account.json falls back to the session
                // (B9) instead of leaving the connection identity-less — which
                // the supervisor reads as a revoked session and stands down from.
                let home = account_dir(&self.data_dir, slot);
                let Some(me) = read_account_file_with_fallback_async(home, slot.to_owned()).await else {
                    return false;
                };
                let mut inner = self.inner.lock().await;
                // A-M1: the account may have been forgotten/replaced while
                // is_authorized ran; never write into a connection that is no
                // longer ours.
                if !self.connection_is_current(&inner, slot, generation, &session) {
                    return false;
                }
                if let Some(connection) = inner
                    .accounts
                    .get_mut(slot)
                    .and_then(|account| account.connection.as_mut())
                {
                    connection.me = Some(Me::from(&me));
                    connection.auth_probe_at = Some(Instant::now());
                }
                // E1 hardening: a switch may have raced this connect while the
                // probe ran. In lazy mode a non-active (or already-demoted)
                // account must not stay fully live — drop the connection and
                // keep the cached identity for the unread sweep instead.
                if self.lazy_accounts_on()
                    && (inner.lazy.contains(slot)
                        || (!inner.active.is_empty() && inner.active != slot))
                {
                    self.demote_to_lazy(&mut inner, slot).await;
                    return false;
                }
                self.start_updates(&mut inner, slot);
                return false;
            }
        };
        if !authorized {
            let mut inner = self.inner.lock().await;
            if !self.connection_is_current(&inner, slot, generation, &session) {
                return false;
            }
            let has_stale_identity = inner
                .accounts
                .get(slot)
                .and_then(|account| account.connection.as_ref())
                .is_some_and(|connection| connection.me.is_some());
            if has_stale_identity {
                // A positive server denial is terminal for this session. Drop
                // its cached identity and update stream so the account cannot
                // remain Ready after revocation.
                self.disconnect(&mut inner, slot).await;
            }
            return true;
        }
        let me = match self.fetch_me(&client).await {
            Ok(me) => me,
            Err(_) => {
                // Transient/offline failure on an authorized session: fall back
                // to the cached identity on disk (just like `probe_authorized`)
                // instead of tearing down `me` and causing NOT_AUTHORIZED errors.
                let home = account_dir(&self.data_dir, slot);
                if let Some(cached_me) =
                    read_account_file_with_fallback_async(home, slot.to_owned()).await
                {
                    let mut inner = self.inner.lock().await;
                    if !self.connection_is_current(&inner, slot, generation, &session) {
                        return false;
                    }
                    if let Some(connection) = inner
                        .accounts
                        .get_mut(slot)
                        .and_then(|account| account.connection.as_mut())
                    {
                        connection.me = Some(Me::from(&cached_me));
                        connection.auth_probe_at = Some(Instant::now());
                    }
                    if self.lazy_accounts_on()
                        && (inner.lazy.contains(slot)
                            || (!inner.active.is_empty() && inner.active != slot))
                    {
                        self.demote_to_lazy(&mut inner, slot).await;
                        return false;
                    }
                    self.start_updates(&mut inner, slot);
                    return false;
                }
                let mut inner = self.inner.lock().await;
                // A-M1: only tear down OUR connection; a replacement built
                // meanwhile owns its own retry chain.
                if !self.connection_is_current(&inner, slot, generation, &session) {
                    return false;
                }
                self.disconnect(&mut inner, slot).await;
                drop(inner);
                self.schedule_connect_retry(slot);
                return false;
            }
        };
        let mut inner = self.inner.lock().await;
        // A-M1: a logout/re-add or rebuild during fetch_me replaced the
        // connection (or removed the record). Writing account.json here used
        // to leave a drawer ghost; now it is skipped.
        if !self.connection_is_current(&inner, slot, generation, &session) {
            return true;
        }
        if let Some(connection) = inner
            .accounts
            .get_mut(slot)
            .and_then(|account| account.connection.as_mut())
        {
            connection.me = Some(me.clone());
            connection.auth_probe_at = Some(Instant::now());
        }
        // Persist the identity even if this connection is about to be demoted:
        // the lazy unread sweep reads account.json beside the database.
        let _ = write_account_file_async(
            account_dir(&self.data_dir, slot),
            AccountFile::from(&me),
        )
        .await;
        // E1 hardening (startup-race RAM leak): a switch racing this connect can
        // make the slot non-active AFTER demote_to_lazy skipped it (it was not
        // ready yet — me is only set now). Re-check under the commit lock: in
        // lazy mode a non-active (or already-demoted) account must not stay fully
        // live. Drop the connection, keep the identity/data just written, and
        // let the unread sweep count it. The active account connects normally.
        if self.lazy_accounts_on()
            && (inner.lazy.contains(slot)
                || (!inner.active.is_empty() && inner.active != slot))
        {
            self.demote_to_lazy(&mut inner, slot).await;
            drop(inner);
            self.refresh_unread_async(false).await;
            return true;
        }
        self.start_updates(&mut inner, slot);
        drop(inner);
        self.refresh_unread_async(false).await;
        true
    }

    /// Pools keep their original transport parameters until rebuilt. Only
    /// include slots that can actually be rebuilt by this route sync.
    fn stale_route_slots(&self, inner: &Inner, desired: &str) -> Vec<String> {
        inner
            .accounts
            .iter()
            .filter_map(|(slot, account)| {
                let conn = account.connection.as_ref()?;
                // reconnect_slots leaves a logout's temporary connection alone.
                // Including it again would spin until the remote logout finishes.
                (conn.route_sig != desired && !self.is_logging_out(slot)).then(|| slot.clone())
            })
            .collect()
    }

    /// Coalesce concurrent requests to apply a changed VPN or proxy route.
    pub async fn sync_route_if_drifted(&self) -> bool {
        let mut any_reconnected = false;
        loop {
            let app = self.settings.snapshot();
            let desired = self.net.current_route_signature(&app);
            let stale = {
                let inner = self.inner.lock().await;
                self.stale_route_slots(&inner, &desired)
            };
            if stale.is_empty() {
                return any_reconnected;
            }
            // Dekker-style SeqCst handoff: publish pending BEFORE testing
            // `route_syncing` so a concurrent runner releasing `route_syncing`
            // is guaranteed to observe either `pending == true` or let us win
            // `swap(true)`, making lost wakeups impossible.
            self.route_sync_pending
                .store(true, std::sync::atomic::Ordering::SeqCst);
            if self
                .route_syncing
                .swap(true, std::sync::atomic::Ordering::SeqCst)
            {
                return any_reconnected;
            }
            struct Reset<'a>(&'a std::sync::atomic::AtomicBool);
            impl Drop for Reset<'_> {
                fn drop(&mut self) {
                    self.0.store(false, std::sync::atomic::Ordering::SeqCst);
                }
            }
            {
                let _reset = Reset(&self.route_syncing);
                loop {
                    self.route_sync_pending
                        .store(false, std::sync::atomic::Ordering::SeqCst);
                    let cur_app = self.settings.snapshot();
                    let cur_desired = self.net.current_route_signature(&cur_app);
                    let cur_stale = {
                        let inner = self.inner.lock().await;
                        self.stale_route_slots(&inner, &cur_desired)
                    };
                    if cur_stale.is_empty() {
                        if !self
                            .route_sync_pending
                            .load(std::sync::atomic::Ordering::SeqCst)
                        {
                            break;
                        }
                        continue;
                    }
                    crate::net::http_client::clear_client_cache();
                    crate::net::webproxy::clear_client_cache();
                    crate::net::hysteria2::clear_connection_pool();
                    self.net.proxy_health.reset();
                    self.reconnect_slots(cur_stale).await;
                    any_reconnected = true;
                }
            }
            // `_reset` released `route_syncing` with SeqCst; check `pending`
            // with SeqCst so any contender that published pending right before
            // release is served without waiting for another trigger.
            if !self
                .route_sync_pending
                .load(std::sync::atomic::Ordering::SeqCst)
            {
                return any_reconnected;
            }
        }
    }

    pub async fn reconnect_all(&self) {
        self.net.proxy_health.reset();
        let slots: Vec<String> = {
            let inner = self.inner.lock().await;
            inner.accounts.keys().cloned().collect()
        };
        self.reconnect_slots(slots).await;
    }

    pub fn spawn_reconnect_all(&self) {
        self.net.proxy_health.reset();
        let Some(app) = self.app.get().cloned() else {
            return;
        };
        spawn_logged("reconnect-all", async move {
            use tauri::Manager;
            if let Some(tg) = app.try_state::<Telegram>() {
                tg.reconnect_all().await;
            }
        });
    }

    pub(crate) async fn publish_proxy_health(&self, health: crate::net::proxy_health::ProxyHealth) {
        let inner = self.inner.lock().await;
        // Account checkout may yield while settings/profile identity changes.
        // Match the cache's full route signature again before sending the event.
        if self.net.proxy_health.current(self).as_ref() != Some(&health) {
            return;
        }
        if let Some(account) = inner.accounts.get(&inner.active) {
            account.ui.send(vec![crate::updates::UiEvent::ProxyHealth {
                proxy_id: health.proxy_id, latency_ms: health.latency_ms,
                status: health.status, checked_at: health.checked_at,
            }]);
        }
    }

    async fn reconnect_slots(&self, slots: Vec<String>) {
        let reconn_guard = self.reconnect_lock.lock().await;
        let mut resume = Vec::new();
        for slot in slots {
            #[cfg(test)]
            self.reconnect_gate_wait().await;
            // The fallback branch below needs to inspect the on-disk session.
            // Do that before taking `inner`; opening SQLite while holding the
            // manager lock can stall every account during a route change.
            let disk_has_auth_key = self.slot_has_auth_key_async(&slot).await;
            let mut inner = self.inner.lock().await;
            // A2: never rebuild a slot whose logout/revoke is in flight — the
            // rebuild would drop the temporary revoke connection and leave the
            // server session alive while the local data is erased.
            if self.is_logging_out(&slot) {
                continue;
            }
            let (prev_me, qr) = {
                let Some(account) = inner.accounts.get(&slot) else {
                    continue;
                };
                // A new route can interrupt the first identity probe, or fix
                // a route that failed before a sender pool could be created.
                // The old probe cannot publish into a new generation. Restart
                // the full startup path so background updates get a new owner.
                if matches!(account.login, Login::Idle)
                    && !inner.lazy.contains(&slot)
                    && inner.adding.as_deref() != Some(slot.as_str())
                    && slot != "0"
                    && !slot.starts_with(PENDING_PREFIX)
                    && match &account.connection {
                        Some(conn) => conn.me.is_none() && conn.session.has_auth_key(),
                        None => disk_has_auth_key,
                    }
                {
                    if account.connection.is_some() {
                        self.disconnect(&mut inner, &slot).await;
                    }
                    resume.push(slot);
                    continue;
                }
                let Some(connection) = account.connection.as_ref() else {
                    continue;
                };
                let prev_me = connection.me.clone();
                let qr = match &account.login {
                    Login::Qr {
                        svg,
                        scanned,
                        expires,
                    } => Some((svg.clone(), Arc::clone(scanned), *expires)),
                    _ => None,
                };
                (prev_me, qr)
            };
            if let Some((svg, scanned, expires)) = qr {
                // A1: the QR poller holds a client dialed through the OLD
                // proxy. Retire it, rebuild the pool through the NEW proxy.
                // If the scan/import already succeeded, keep the flag so the
                // next state() finishes Ready instead of asking for a second
                // scan; otherwise drop to Idle and let state() re-export a
                // fresh QR. No network here: the export runs outside this lock.
                // Retire the poller BEFORE reading the flag: a poll that
                // completes in this window then sees the new generation and
                // does not claim a scan for the login we are replacing.
                let owns_poller = inner.qr_slot.as_deref() == Some(slot.as_str());
                if owns_poller {
                    self.qr_generation
                        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                }
                let was_scanned = scanned.load(std::sync::atomic::Ordering::Relaxed);
                // Abort+await the poller (not just the generation bump) so it
                // stops polling and releases its client/session before the
                // rebuild. The bump alone leaves it alive up to 3 s, racing the
                // fresh SqliteSession instance disconnect loads on the same file
                // (a late home-DC write could be lost, dropping a confirmed
                // scan). Closing the pool rename-safe is disconnect's own job.
                // Only abort if this slot OWNS the poller: a kept confirmed scan
                // on another slot must not steal the active poller.
                if owns_poller {
                    if let Some(task) = inner.qr_task.take() {
                        task.stop().await;
                    }
                }
                self.disconnect(&mut inner, &slot).await;
                if let Some(account) = inner.accounts.get_mut(&slot) {
                    account.login = if was_scanned {
                        Login::Qr {
                            svg,
                            scanned,
                            expires,
                        }
                    } else {
                        Login::Idle
                    };
                }
                let _ = self.connect(&mut inner, &slot).await;
                continue;
            }
            if let Some(prev_me) = prev_me {
                // Keep the already-authenticated identity populated across the
                // pool rebuild so concurrent UI IPCs never hit NOT_AUTHORIZED
                // while the new transport/proxy connects in the background.
                self.disconnect(&mut inner, &slot).await;
                match self.connect(&mut inner, &slot).await {
                    Ok(conn) => {
                        conn.me = Some(prev_me);
                        if self.lazy_accounts_on()
                            && (inner.lazy.contains(&slot)
                                || (!inner.active.is_empty() && inner.active != slot))
                        {
                            self.demote_to_lazy(&mut inner, &slot).await;
                        } else {
                            self.start_updates(&mut inner, &slot);
                        }
                    }
                    Err(_) => {
                        drop(inner);
                        self.schedule_connect_retry(&slot);
                    }
                }
            } else {
                // B2: mid-login (phone/code/password) or a half-built connection.
                // Rebuild the pool with the new proxy WITHOUT orphaning the login
                // step: disconnect resets login to Idle, so capture and restore it.
                // The session (auth key) is reloaded from disk, so a pending
                // LoginToken/PasswordToken stays valid for the same key. connect
                // opens sockets lazily, so this holds no network await and the
                // whole rebuild is atomic under this one lock hold.
                let Some(account) = inner.accounts.get_mut(&slot) else {
                    continue;
                };
                let login = std::mem::replace(&mut account.login, Login::Idle);
                self.disconnect(&mut inner, &slot).await;
                let _ = self.connect(&mut inner, &slot).await;
                // Restore the step even if connect failed transiently: the
                // window's state() re-drives it rather than dropping the user
                // back to an empty login.
                if let Some(account) = inner.accounts.get_mut(&slot) {
                    account.login = login;
                }
            }
        }
        drop(reconn_guard);
        self.resume_slots(resume).await;
    }

    /// Updates custom MTProto `initConnection` fingerprint values and rebuilds
    /// connected account pools so Telegram sees the new metadata immediately.
    pub async fn set_device_fingerprint(
        &self,
        device_model: &str,
        system_version: &str,
        app_version: &str,
    ) -> Result<crate::settings::AppSettings, UiError> {
        let settings = self
            .settings
            .set_device_fingerprint(device_model, system_version, app_version)?;
        self.reconnect_all().await;
        Ok(settings)
    }

    /// Probes candidate proxies (skipping entries checked < 2 min ago) and
    /// switches to the fastest reachable proxy if different from the active one.
    pub async fn maybe_rotate_proxy(&self, force: bool) -> Result<Option<crate::settings::AppSettings>, UiError> {
        self.rotate_proxy_inner(force, !force).await
    }

    async fn rotate_proxy_inner(
        &self,
        force_probe: bool,
        require_proxy_enabled: bool,
    ) -> Result<Option<crate::settings::AppSettings>, UiError> {
        let snap = self.settings.snapshot();
        if snap.proxies.len() < 2
            || (require_proxy_enabled
                && (!snap.proxy_enabled || !snap.proxy_rotation_enabled || snap.tg_ws_proxy_enabled))
        {
            return Ok(None);
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        let stale: Vec<_> = snap
            .proxies
            .iter()
            .filter(|p| p.enabled && (force_probe || now - p.last_checked_at.unwrap_or(0) > 120))
            .cloned()
            .collect();
        if !stale.is_empty() {
            let results = crate::net::ping::check_all(
                stale,
                snap.doh_provider,
                snap.custom_doh_url.clone(),
                snap.ip_strategy,
                snap.tg_ws_proxy_dc_map.clone(),
            )
            .await;
            let _ = self.settings.update_proxy_pings(&results)?;
        }

        // Re-check current settings after network probe so a user turning proxy off
        // mid-probe is never overridden by select_proxy().
        let fresh = self.settings.snapshot();
        if require_proxy_enabled
            && (!fresh.proxy_enabled || !fresh.proxy_rotation_enabled || fresh.tg_ws_proxy_enabled)
        {
            return Ok(None);
        }

        let active_ping = fresh.active_proxy_id.as_deref().and_then(|active_id| {
            fresh
                .proxies
                .iter()
                .find(|p| p.id == active_id && p.enabled)
                .and_then(|p| p.last_ping_ms)
        });

        let best = fresh
            .proxies
            .iter()
            .filter(|p| p.enabled)
            .filter_map(|p| p.last_ping_ms.map(|ms| (ms, p)))
            .min_by_key(|(ms, _)| *ms)
            .map(|(ms, p)| (ms, p.id.clone()));

        if let Some((best_ping, best_id)) = best {
            if fresh.active_proxy_id.as_deref() != Some(best_id.as_str())
                && should_switch_proxy(active_ping, best_ping, !require_proxy_enabled)
            {
                let updated = self.settings.select_proxy(Some(&best_id))?;
                crate::net::http_client::clear_client_cache();
                crate::net::webproxy::clear_client_cache();
                crate::net::hysteria2::clear_connection_pool();
                crate::net_log::NetLog::global().record(
                    "proxy",
                    "ROTATE",
                    &best_id,
                    None,
                    0,
                    true,
                    "switched to lowest-RTT proxy",
                );
                self.reconnect_all().await;
                return Ok(Some(updated));
            }
        }
        Ok(Some(fresh.as_ref().clone()))
    }

    /// Returns the active account's home DC ID (defaulting to DC2 when unavailable),
    /// used by multi-DC TG WS Proxy diagnostics (#038).
    pub async fn active_home_dc(&self) -> i32 {
        let inner = self.inner.lock().await;
        let slot = inner.active.as_str();
        let session = inner
            .accounts
            .get(slot)
            .and_then(|acc| acc.connection.as_ref())
            .map(|conn| Arc::clone(&conn.session));
        drop(inner);
        session
            .and_then(|s| grammers_session::Session::home_dc_id(&*s).ok())
            .filter(|dc| (1..=5).contains(dc))
            .unwrap_or(2)
    }

    fn subscription_refresh_gens() -> &'static std::sync::Mutex<HashMap<String, u64>> {
        static SUB_GEN: OnceLock<std::sync::Mutex<HashMap<String, u64>>> = OnceLock::new();
        SUB_GEN.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
    }

    fn next_subscription_refresh_gen(sub_id: &str) -> u64 {
        let mut g = Self::subscription_refresh_gens()
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let entry = g.entry(sub_id.to_owned()).or_insert(0);
        *entry = entry.wrapping_add(1);
        *entry
    }

    fn is_latest_subscription_refresh_gen(sub_id: &str, gen_id: u64) -> bool {
        let g = Self::subscription_refresh_gens()
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        g.get(sub_id).copied().unwrap_or(0) == gen_id
    }

    pub async fn refresh_subscription_by_id(&self, id: &str) -> Result<crate::settings::AppSettings, UiError> {
        if !self.settings.network_allowed() {
            return Err(UiError::new(
                "NETWORK_BLOCKED",
                "Сеть отключена настройками безопасности",
            ));
        }
        let snap = self.settings.snapshot();
        let before_route = self.net.current_route_signature(&snap);
        let sub = snap
            .proxy_subscriptions
            .iter()
            .find(|s| s.id == id)
            .cloned()
            .ok_or_else(|| UiError::new("SUB_NOT_FOUND", "subscription not found"))?;
        let gen_id = Self::next_subscription_refresh_gen(id);
        let hwid = crate::net::subscription::compute_hwid_token(&self.config_dir);
        let res = crate::net::subscription::fetch_subscription(
            &sub,
            &hwid,
            snap.doh_provider,
            &snap.custom_doh_url,
            snap.ip_strategy,
        )
        .await
        .map_err(|e| e.message);
        // Drop stale out-of-order refresh responses (#064).
        if !Self::is_latest_subscription_refresh_gen(id, gen_id) {
            return Ok(self.settings.get());
        }
        let ok = res.is_ok();
        let updated = self
            .settings
            .apply_subscription_refresh_checked(id, Some(&sub.url), res)?;
        // Reconnect ONLY when the effective active/media route actually changed (#063).
        if ok && self.net.current_route_signature(&updated) != before_route {
            crate::net::http_client::clear_client_cache();
            crate::net::webproxy::clear_client_cache();
            crate::net::hysteria2::clear_connection_pool();
            self.reconnect_all().await;
        }
        Ok(updated)
    }

    pub async fn refresh_due_subscriptions(&self, force: bool) -> Result<crate::settings::AppSettings, UiError> {
        if !self.settings.network_allowed() {
            return Err(UiError::new(
                "NETWORK_BLOCKED",
                "Сеть отключена настройками безопасности",
            ));
        }
        let snap = self.settings.snapshot();
        let before_route = self.net.current_route_signature(&snap);
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        let hwid = crate::net::subscription::compute_hwid_token(&self.config_dir);
        let mut any_ok = false;
        let mut latest = snap.as_ref().clone();
        for sub in &snap.proxy_subscriptions {
            if !force {
                if sub.auto_update_hours == 0 {
                    continue;
                }
                let period = i64::from(sub.auto_update_hours) * 3600;
                if now - sub.last_updated_at.unwrap_or(0) < period {
                    continue;
                }
            }
            let gen_id = Self::next_subscription_refresh_gen(&sub.id);
            let res = crate::net::subscription::fetch_subscription(
                sub,
                &hwid,
                snap.doh_provider,
                &snap.custom_doh_url,
                snap.ip_strategy,
            )
            .await
            .map_err(|e| e.message);
            if !Self::is_latest_subscription_refresh_gen(&sub.id, gen_id) {
                latest = self.settings.get();
                continue;
            }
            let fetched = res.is_ok();
            latest = match self
                .settings
                .apply_subscription_refresh_checked(&sub.id, Some(&sub.url), res)
            {
                Ok(updated) => updated,
                Err(err) => {
                    if any_ok && self.net.current_route_signature(&latest) != before_route {
                        crate::net::http_client::clear_client_cache();
                        crate::net::webproxy::clear_client_cache();
                        crate::net::hysteria2::clear_connection_pool();
                        self.reconnect_all().await;
                    }
                    return Err(err);
                }
            };
            any_ok |= fetched;
        }
        if any_ok && self.net.current_route_signature(&latest) != before_route {
            crate::net::http_client::clear_client_cache();
            crate::net::webproxy::clear_client_cache();
            crate::net::hysteria2::clear_connection_pool();
            self.reconnect_all().await;
        }
        Ok(latest)
    }

    async fn try_auto_rotate_proxy(&self) -> bool {
        let snap = self.settings.snapshot();
        if !snap.proxy_enabled
            || !snap.proxy_rotation_enabled
            || snap.tg_ws_proxy_enabled
            || snap.proxies.len() < 2
        {
            return false;
        }
        let cooldown = Duration::from_secs(u64::from(snap.proxy_rotation_timeout_sec.clamp(5, 60)));
        {
            let mut guard = self
                .last_proxy_rotation
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            if guard.is_some_and(|at| at.elapsed() < cooldown) {
                return false;
            }
            *guard = Some(Instant::now());
        }
        let prev = snap.active_proxy_id.clone();
        match self.rotate_proxy_inner(true, true).await {
            Ok(Some(next)) => next.active_proxy_id != prev,
            _ => false,
        }
    }

    /// F-2 test seam: consumed once per reconnect_all call (first slot).
    #[cfg(test)]
    async fn reconnect_gate_wait(&self) {
        let gate = self
            .reconnect_gate
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        if let Some(gate) = gate {
            gate.parked.notify_one();
            gate.resume.notified().await;
        }
    }

    /// The slot the existing commands talk to, or an error if nobody is
    /// signed in.
    fn active_slot(&self, inner: &Inner) -> Result<String, UiError> {
        if inner.active.is_empty() {
            return Err(UiError::new("NOT_AUTHORIZED", "not signed in"));
        }
        Ok(inner.active.clone())
    }

    pub async fn state(&self) -> Result<UiState, UiError> {
        let mut inner = self.inner.lock().await;
        self.state_locked(&mut inner).await
    }

    async fn state_locked(&self, inner: &mut Inner) -> Result<UiState, UiError> {
        // A login in progress has the screen, whatever is behind it. With
        // no active account, the accounts on disk come first (startup may
        // still be connecting them); only a truly empty install falls
        // through to the first-run login slot "0".
        let slot = match &inner.adding {
            Some(slot) => slot.clone(),
            None if inner.active.is_empty() => {
                self.pick_active(inner);
                if inner.active.is_empty() {
                    if self.slot_hidden_async("0").await? {
                        return Ok(if inner.keys.is_none() {
                            UiState::NeedKeys
                        } else {
                            UiState::NeedPhone
                        });
                    }
                    "0".to_owned()
                } else {
                    inner.active.clone()
                }
            }
            None => inner.active.clone(),
        };
        let result = self.current_for(inner, &slot).await;
        // Active-never-lazy hardening: resolving the ACTIVE account can fail
        // transiently (a fetch_me network blip, e.g. right after a logout picked
        // a new active slot and cleared its lazy flag). Schedule a background
        // retry so it does not sit offline with no supervisor. Login/scratch
        // slots are left to the window's own state() polling.
        if result.is_err() && inner.adding.is_none() && !slot.is_empty() && slot == inner.active {
            self.schedule_connect_retry(&slot);
        }
        result
    }

    /// Handles for the active authorized account, or an error if nobody is
    /// signed in. The active slot is captured before the second lock wait, so
    /// even a concurrent switch can only keep the operation on its first
    /// account or fail its checkout — never silently substitute another one.
    pub async fn handles(&self) -> Result<Handles, UiError> {
        let slot = {
            let inner = self.inner.lock().await;
            self.active_slot(&inner)?
        };
        self.handles_for(&slot).await
    }

    /// Handles for one explicit account. Long-running IPC operations receive
    /// their slot from the caller and check it out before their first await;
    /// later account switches cannot retarget the RPC, UI events or database.
    pub async fn handles_for(&self, slot: &str) -> Result<Handles, UiError> {
        validate_slot(slot)?;
        // Pending login directories are scratch state for login commands only.
        // They may exist in `inner.accounts`, so relying on `known_slots` below
        // would let a direct action IPC check out a half-authenticated login.
        if slot.starts_with(PENDING_PREFIX) {
            return Err(UiError::new("NOT_AUTHORIZED", "not signed in"));
        }
        if self.slot_hidden_async(slot).await? {
            return Err(UiError::new("NOT_AUTHORIZED", "not signed in"));
        }
        let (slot_generation, registered) = {
            let inner = self.inner.lock().await;
            (self.lifecycle_gen(slot), inner.accounts.contains_key(slot))
        };
        let known_slots = if registered {
            Vec::new()
        } else {
            self.known_slots_async().await?
        };
        let mut inner = self.inner.lock().await;
        if self.is_logging_out(slot) {
            return Err(UiError::new("ACCOUNT_GONE", "the account is not available"));
        }
        if !inner.accounts.contains_key(slot)
            && (self.lifecycle_gen(slot) != slot_generation
                || !known_slots.iter().any(|known| known == slot))
        {
            return Err(UiError::new("NOT_AUTHORIZED", "not signed in"));
        }
        // E1: a lazy account holds no connection. Checking it out would build a
        // half-connection (a pool with no identity) and let an inactive account
        // send; it must be promoted through accounts_switch first.
        if inner.lazy.contains(slot) {
            return Err(UiError::new("NOT_AUTHORIZED", "account is not connected"));
        }
        let ui = Arc::clone(&self.ensure_account(&mut inner, slot).ui);
        let connection = self.connect(&mut inner, slot).await?;
        let me = connection
            .me
            .as_ref()
            .ok_or_else(|| UiError::new("NOT_AUTHORIZED", "not signed in"))?;
        // State resolution adopts authenticated scratch slots under Telegram's
        // user id. Explicit action checkout must never bypass that check and
        // route one directory's events/database through another identity.
        if slot != me.id.to_string() {
            return Err(UiError::new(
                "ACCOUNT_ID_MISMATCH",
                "account identity does not match its slot",
            ));
        }
        Ok(Handles {
            client: connection.client.clone(),
            media_client: connection.media_client.clone(),
            session: Arc::clone(&connection.session),
            db: Arc::clone(&connection.db),
            slot: slot.to_owned(),
            ui,
            self_id: me.id,
            generation: self.lifecycle_gen(slot),
        })
    }

    pub(crate) async fn ready_outbox_slots(&self) -> Vec<String> {
        let inner = self.inner.lock().await;
        inner.accounts.iter().filter_map(|(slot, account)| {
            let connection = account.connection.as_ref()?;
            // A quiet update stream may not publish connectivity yet. The
            // authorized sender itself reports transport failures to outbox.
            (!inner.lazy.contains(slot) && connection.me.is_some() && !self.is_logging_out(slot))
                .then(|| slot.clone())
        }).collect()
    }

    /// A speculative thumbnail must never connect an offline/lazy account.
    pub(crate) async fn connected_handles(&self, slot: &str) -> Result<Handles, UiError> {
        validate_slot(slot)?;
        if self.slot_hidden_async(slot).await? || self.is_logging_out(slot) {
            return Err(UiError::new("ACCOUNT_GONE", "the account is not available"));
        }
        let inner = self.inner.lock().await;
        if inner.lazy.contains(slot) { return Err(UiError::new("PRELOAD_OFFLINE", "account is sleeping")); }
        let account = inner.accounts.get(slot).ok_or_else(|| UiError::new("PRELOAD_OFFLINE", "account is offline"))?;
        let connection = account.connection.as_ref().ok_or_else(|| UiError::new("PRELOAD_OFFLINE", "account is offline"))?;
        let me = connection.me.as_ref().ok_or_else(|| UiError::new("PRELOAD_OFFLINE", "account is offline"))?;
        if !connection.online.load(std::sync::atomic::Ordering::Acquire) { return Err(UiError::new("PRELOAD_OFFLINE", "account is offline")); }
        Ok(Handles { client: connection.client.clone(), media_client: connection.media_client.clone(), session: Arc::clone(&connection.session), db: Arc::clone(&connection.db), slot: slot.to_owned(), ui: Arc::clone(&account.ui), self_id: me.id, generation: self.lifecycle_gen(slot) })
    }

    pub async fn warm_chat_preview(&self, slot: &str, peer_id: i64) -> Result<(), UiError> {
        validate_slot(slot)?;
        let root = self.cache_dir_for(slot);
        let rows = self.with_slot_db_local(Some(slot), move |conn| {
            cache::load_messages(conn, peer_id, None, crate::warmup::WARM_MESSAGES)
                .map_err(UiError::internal)
        }).await?;
        // Thumbnail existence checks and metadata touches can walk the cache
        // directory, so keep them outside the serialized SQLite writer lock.
        tauri::async_runtime::spawn_blocking(move || {
            crate::warmup::touch_local_thumbs(&root, &rows);
        }).await.map_err(UiError::internal)?;
        Ok(())
    }

    pub async fn preload_message_thumb(&self, slot: &str, peer_id: i64, message_id: i32, request_id: &str) -> Result<String, UiError> {
        validate_slot(slot)?;
        let cancel = self.thumb_preloads.begin(slot, request_id)?;
        let work = async {
            let _permit = self.thumb_preloads.permits.acquire().await.map_err(UiError::internal)?;
            let app_settings = self.settings.snapshot();
            let privacy = self.settings.privacy_for(slot);
            if crate::warmup::preload_network_blocked(
                self.settings.network_allowed(),
                app_settings.streamer_mode,
                privacy.ghost_read,
                privacy.ghost_typing,
                privacy.ghost_online,
                privacy.spoiler_chat_ids.contains(&peer_id),
            ) {
                return Err(UiError::new("PRELOAD_DISABLED", "speculative network work is disabled"));
            }
            let handles = self.connected_handles(slot).await?;
            // Settings may change while the account handle is being resolved;
            // recheck immediately before the first network-capable operation.
            let app_settings = self.settings.snapshot();
            let privacy = self.settings.privacy_for(slot);
            if crate::warmup::preload_network_blocked(
                self.settings.network_allowed(),
                app_settings.streamer_mode,
                privacy.ghost_read,
                privacy.ghost_typing,
                privacy.ghost_online,
                privacy.spoiler_chat_ids.contains(&peer_id),
            ) {
                return Err(UiError::new("PRELOAD_DISABLED", "speculative network work is disabled"));
            }
            let eligible = crate::chats::with_db_async(&handles.db, move |conn| {
                Ok(cache::get_message_checked(conn, peer_id, message_id)?.is_some_and(|row| crate::warmup::thumbnail_eligible(&row)))
            }).await?;
            if !eligible { return Err(UiError::new("PRELOAD_SKIPPED", "thumbnail is not eligible")); }
            let (_, lease) = self.begin_message_cache_access(Some(slot), peer_id, message_id).await?;
            crate::chats::message_image_with_handles(self, handles, peer_id, message_id, lease).await
        };
        let result = tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(UiError::new("PRELOAD_CANCELLED", "thumbnail preload was cancelled")),
            result = work => result,
        };
        self.thumb_preloads.finish(slot, request_id);
        result
    }

    pub fn cancel_thumb_preload(&self, slot: &str, request_id: &str) -> Result<(), UiError> {
        validate_slot(slot)?;
        self.thumb_preloads.cancel(slot, request_id)
    }

    /// Logout reserves the slot before the remote RPC, but its generation only
    /// changes at local teardown. Pause new sends in that interval. A cancelled
    /// logout can safely resume the same queue with the original random IDs.
    pub(crate) fn ensure_send_current(&self, handles: &Handles) -> Result<(), UiError> {
        let logging_out = self.logging_out
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(&handles.slot)
            .is_some_and(|entry| entry.generation == handles.generation);
        if !self.slot_is_current(&handles.slot, handles.generation) {
            return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
        }
        if logging_out {
            return Err(UiError::new("OUTBOX_PAUSED", "Выполняется выход из аккаунта"));
        }
        Ok(())
    }

    pub(crate) fn outbox_folder(&self, handles: &Handles) -> PathBuf {
        account_dir(&self.data_dir, &handles.slot).join("outbox")
    }

    #[cfg(test)]
    pub(crate) async fn test_seed_connected_slot(&self, slot: &str, id: i64) -> Handles {
        let mut inner = self.inner.lock().await;
        self.ensure_account(&mut inner, slot);
        let conn = self.connect(&mut inner, slot).await.unwrap();
        conn.me = Some(Me {
            id,
            name: format!("User {id}"),
            ..Default::default()
        });
        // The helper models an already-authorized connection. Keep the probe
        // fresh so tests that switch between seeded accounts do not perform a
        // real Telegram authorization RPC.
        conn.auth_probe_at = Some(Instant::now());
        drop(inner);
        self.handles_for(slot).await.unwrap()
    }

    /// The account's reaction capabilities — its Premium flag and the server's
    /// emoji -> premium map — for the picker filter in `actions`.
    ///
    /// Both requests are read-only (`users.getUsers` with `InputUserSelf` and
    /// `messages.getAvailableReactions`); neither marks anything read, so
    /// `ghost_read` is untouched, and neither is a writing action, so no
    /// offline packet is involved. They run in parallel and only on a cache
    /// miss: a fresh entry answers without touching the network. `None` means
    /// the state is unknown (an RPC failed, or the answer did not identify the
    /// account): callers then behave exactly as before this cache existed.
    ///
    /// `users.getUsers` rather than `Client::get_me`: the latter panics when
    /// the response does not hold exactly one user, and a picker filter must
    /// degrade to "unfiltered", never crash.
    ///
    /// A TTL miss is deliberately NOT single-flighted (contrast
    /// `media_flight`): two parallel opens of cold chats both pay the pair of
    /// RPCs — at most once per 20 minutes per account — and the duplicate is
    /// harmless: both insert an identical state under the same
    /// generation-gated key. A second flight registry for this window would
    /// add a lock, leader-drop handling and cleanup paths to a cache that is
    /// already bounded and idempotent.
    pub(crate) async fn reaction_state(&self, handles: &Handles) -> Option<Arc<ReactionStateCache>> {
        let cache_epoch = self
            .reaction_cache_epoch
            .load(std::sync::atomic::Ordering::Acquire);
        let key = (handles.slot.clone(), handles.generation);
        let entry = {
            let cache = self.reaction_state.read();
            cache.get(&key).cloned()
        };
        if let Some(state) = &entry {
            if state.is_fresh(Instant::now()) {
                return Some(Arc::clone(state));
            }
        }
        // An expired entry still names a hash the server can answer with
        // NotModified, which keeps a periodic refresh cheap.
        let hash = entry.as_ref().map_or(0, |state| state.hash);
        let users = tl::functions::users::GetUsers {
            id: vec![tl::enums::InputUser::UserSelf],
        };
        let list = tl::functions::messages::GetAvailableReactions { hash };
        let (users, list) = tokio::join!(
            handles.client.invoke(&users),
            handles.client.invoke(&list)
        );
        let premium = users.ok()?.into_iter().find_map(|user| match user {
            tl::enums::User::User(user) if user.is_self => Some(user.premium),
            _ => None,
        })?;
        let (free_map, hash) = match list.ok()? {
            tl::enums::messages::AvailableReactions::Reactions(list) => {
                let hash = list.hash;
                (reaction_premium_map(list.reactions), hash)
            }
            // Our hash asked "is it still this list?" — yes, keep the map.
            tl::enums::messages::AvailableReactions::NotModified => {
                (entry.as_ref()?.free_map.clone(), entry.as_ref()?.hash)
            }
        };
        let state = Arc::new(ReactionStateCache {
            premium,
            free_map,
            hash,
            fetched_at: Instant::now(),
        });
        // Never resurrect an entry for a slot that was logged out or adopted
        // while the RPCs were in flight. Lock order: `slot_lifecycle` ->
        // `reaction_state`, matching `bump_lifecycle`.
        {
            let lifecycle = self.slot_lifecycle.read();
            let current_gen = lifecycle.get(&handles.slot).copied().unwrap_or(0);
            if current_gen == handles.generation {
                let mut cache = self.reaction_state.write();
                if self
                    .reaction_cache_epoch
                    .load(std::sync::atomic::Ordering::Acquire)
                    == cache_epoch
                {
                    cache.insert(key, Arc::clone(&state));
                }
            }
        }
        Some(state)
    }

    /// One delayed retry per slot after a transient connect failure (a
    /// failed fetch_me on an authorized session). The pending set keeps a
    /// single chain per account; connect_slot's own connection guard makes
    /// any overlap with the supervisor's rebuild harmless.
    fn schedule_connect_retry(&self, slot: &str) {
        let Some(app) = self.app.get().cloned() else { return };
        {
            let mut set = self
                .connect_retrying
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if !set.insert(slot.to_owned()) {
                return;
            }
        }
        let retrying = Arc::clone(&self.connect_retrying);
        let slot_owned = slot.to_owned();
        spawn_logged("connect-retry", async move {
            tokio::time::sleep(Duration::from_secs(5)).await;
            retrying
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&slot_owned);
            use tauri::Manager;
            if let Some(tg) = app.try_state::<Telegram>() {
                let transport_ok = tg.connect_slot(&slot_owned).await;
                if !transport_ok {
                    let _ = tg.try_auto_rotate_proxy().await;
                }
            }
        });
    }

    /// Ghost online: a send reveals the account as online, so one second
    /// later an `account.updateStatus(offline)` packet closes that window
    /// (the Nagram mechanism). Best effort — a failed packet only means the
    /// status expires on its own. One pending packet at a time per account:
    /// a burst of sends coalesces into the delayed packet already scheduled
    /// for that account.
    pub fn schedule_offline_packet(&self, client: Client, slot: &str) {
        // The slot rides with the caller's Handles (captured at checkout),
        // so the flag bucket is ALWAYS the sending account's — no try_lock
        // guess, no shared fallback bucket that could coalesce two accounts.
        let pending = {
            let mut map = self
                .offline_pending
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            Arc::clone(
                map.entry(slot.to_owned())
                    .or_insert_with(|| Arc::new(std::sync::atomic::AtomicBool::new(false))),
            )
        };
        if pending.swap(true, std::sync::atomic::Ordering::Relaxed) {
            return;
        }
        spawn_logged("offline-packet", async move {
            tokio::time::sleep(Duration::from_secs(1)).await;
            // Clear BEFORE the invoke: a send landing inside the RPC window
            // must schedule a fresh packet, not coalesce into this one —
            // otherwise that send's online window never closes.
            pending.store(false, std::sync::atomic::Ordering::Relaxed);
            let request = tl::functions::account::UpdateStatus { offline: true };
            // Best effort with a finite timeout so hanging RPCs can never stack
            // unbounded background tasks and `Client` clones.
            match tokio::time::timeout(Duration::from_secs(10), client.invoke(&request)).await {
                Ok(Ok(_)) => {}
                Ok(Err(err)) => {
                    tracing::debug!("ghost online: offline packet failed: {err}");
                }
                Err(_) => {
                    tracing::debug!("ghost online: offline packet timed out");
                }
            }
        });
    }

    pub async fn save_keys(&self, api_id: i32, api_hash: &str) -> Result<UiState, UiError> {
        let keys = ApiKeys::parse(api_id, api_hash)
            .ok_or_else(|| UiError::new("KEYS_INVALID", "malformed api_id or api_hash"))?;

        let mut inner = self.inner.lock().await;
        if inner.keys.as_ref() == Some(&keys) {
            return self.state_locked(&mut inner).await;
        }

        // A-M9: two-phase commit. Persist the new keys FIRST (the fallible
        // config write), keeping a backup of the on-disk state. Erasing the
        // accounts before the write used to leave the old keys on disk with
        // every session already gone whenever the write failed. Authorization
        // keys are bound to the api_id they were created with, so every
        // account's session goes, not just the active one's.
        let backup = config::load_keys(&self.config_dir);
        // Telegram only validates the keys when a login code is requested
        // (API_ID_INVALID), so nothing more can be checked at this point.
        config::save_keys(&self.config_dir, &keys)?;
        if let Err(err) = self.forget_all_accounts(&mut inner).await {
            // Roll the config back so a failed cleanup does not leave new keys
            // paired with a half-erased account set.
            match &backup {
                Some(old) => {
                    let _ = config::save_keys(&self.config_dir, old);
                }
                None => {
                    let _ = config::clear_keys(&self.config_dir);
                }
            }
            return Err(err);
        }
        inner.keys = Some(keys);
        self.state_locked(&mut inner).await
    }

    pub async fn clear_keys(&self) -> Result<UiState, UiError> {
        let mut inner = self.inner.lock().await;
        // A-M9: clear the config first (fallible), back it up, and only then
        // erase the accounts; roll back if the cleanup fails.
        let backup = config::load_keys(&self.config_dir);
        config::clear_keys(&self.config_dir)?;
        if let Err(err) = self.forget_all_accounts(&mut inner).await {
            if let Some(old) = &backup {
                let _ = config::save_keys(&self.config_dir, old);
            }
            return Err(err);
        }
        inner.keys = None;
        Ok(UiState::NeedKeys)
    }

    pub async fn request_code(&self, phone: &str) -> Result<UiState, UiError> {
        let phone: String = phone
            .chars()
            .filter(|c| c.is_ascii_digit() || *c == '+')
            .collect();
        if phone.trim_start_matches('+').len() < 5 {
            return Err(UiError::new("PHONE_NUMBER_INVALID", "phone number too short"));
        }
        let mut inner = self.inner.lock().await;
        let api_hash = match &inner.keys {
            Some(keys) => keys.api_hash.clone(),
            None => return Ok(UiState::NeedKeys),
        };
        // Login commands address the pending login when one exists; with
        // none they drive the first account (or the first run's fresh one).
        let slot = self.login_slot(&mut inner);
        // A scan/sign-in may have finished while this command queued: don't
        // reset an already-authorized account to a fresh code request.
        if Self::slot_login_settled(&inner, &slot) {
            return self.state_locked(&mut inner).await;
        }
        // Defensive: retire any live QR poller under the lock after confirming
        // login is not settled, so a concurrent login_qr() cannot leave a newer
        // poller running behind the phone code form.
        self.qr_generation
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        if let Some(task) = inner.qr_task.take() {
            task.stop().await;
        }
        let client = self.connect(&mut inner, &slot).await?.client.clone();
        let token = with_login_timeout(client.request_login_code(&phone, &api_hash)).await?;
        let account = self.ensure_account(&mut inner, &slot);
        account.login = Login::CodeSent {
            token,
            phone: phone.clone(),
        };
        Ok(UiState::NeedCode { phone })
    }

    pub async fn submit_code(&self, code: &str) -> Result<UiState, UiError> {
        let mut inner = self.inner.lock().await;
        let slot = self.login_slot(&mut inner);
        if !matches!(self.ensure_account(&mut inner, &slot).login, Login::CodeSent { .. }) {
            return Err(wrong_stage());
        }
        let client = self.connect(&mut inner, &slot).await?.client.clone();

        // Keep Login::CodeSent intact in account state across the await so dropping
        // the command future mid-RPC never leaves the account stuck in Login::Idle.
        let result = {
            let Login::CodeSent { token, .. } = &self.ensure_account(&mut inner, &slot).login else {
                unreachable!();
            };
            tokio::time::timeout(LOGIN_RPC_TIMEOUT, client.sign_in(token, code.trim())).await
        };
        drop(client);
        let result = match result {
            Ok(result) => result,
            Err(_) => {
                // Timed out: Login::CodeSent is still in place so the user can retry.
                return Err(UiError::new(
                    "NETWORK",
                    "Telegram did not respond in time; check the network or proxy",
                ));
            }
        };
        match result {
            Ok(_) => {
                self.ensure_account(&mut inner, &slot).login = Login::Idle;
                self.ready(&mut inner, &slot).await
            }
            Err(SignInError::PasswordRequired(_)) => {
                self.ensure_account(&mut inner, &slot).login =
                    Login::PasswordPending { hint: None };
                let client = self.connect(&mut inner, &slot).await?.client.clone();
                match self.probe_password(&client).await {
                    Ok(Some(token)) => {
                        let hint = token.hint().map(str::to_owned);
                        self.ensure_account(&mut inner, &slot).login = Login::PasswordNeeded(token);
                        Ok(UiState::NeedPassword { hint })
                    }
                    // 2FA is required but no usable SRP parameters came back
                    // (pending reset / malformed reply): PasswordPending stays installed.
                    Ok(None) => Err(UiError::new(
                        "PASSWORD_UNAVAILABLE",
                        "cloud password parameters are unavailable; try again",
                    )),
                    Err(err) => Err(err),
                }
            }
            Err(err) => {
                let err = UiError::from(err);
                // An expired code cannot be retried; anything else keeps Login::CodeSent.
                if err.code == "PHONE_CODE_EXPIRED" {
                    self.ensure_account(&mut inner, &slot).login = Login::Idle;
                }
                Err(err)
            }
        }
    }

    pub async fn submit_password(&self, password: &str) -> Result<UiState, UiError> {
        let mut inner = self.inner.lock().await;
        let slot = self.login_slot(&mut inner);
        let stage = std::mem::replace(
            &mut self.ensure_account(&mut inner, &slot).login,
            Login::Idle,
        );
        let (token, saved_hint) = match stage {
            Login::PasswordNeeded(token) => {
                let hint = token.hint().map(str::to_owned);
                (token, hint)
            }
            Login::PasswordPending { hint } => {
                // Keep recoverable PasswordPending installed across awaits so cancellation
                // never drops the password-entry stage back to Login::Idle.
                self.ensure_account(&mut inner, &slot).login =
                    Login::PasswordPending { hint: hint.clone() };
                let client = self.connect(&mut inner, &slot).await?.client.clone();
                match self.probe_password(&client).await {
                    Ok(Some(token)) => {
                        let next_hint = token.hint().map(str::to_owned).or(hint);
                        (token, next_hint)
                    }
                    Ok(None) => {
                        if matches!(self.probe_authorized(&client).await, Ok(true)) {
                            drop(client);
                            self.ensure_account(&mut inner, &slot).login = Login::Idle;
                            return self.ready(&mut inner, &slot).await;
                        }
                        return Err(UiError::new(
                            "PASSWORD_UNAVAILABLE",
                            "cloud password parameters are unavailable; try again",
                        ));
                    }
                    Err(err) => return Err(err),
                }
            }
            other => {
                self.ensure_account(&mut inner, &slot).login = other;
                return Err(wrong_stage());
            }
        };
        // Keep PasswordPending installed while check_password awaits so future cancellation
        // preserves a recoverable password stage rather than leaving Login::Idle.
        self.ensure_account(&mut inner, &slot).login = Login::PasswordPending {
            hint: saved_hint.clone(),
        };
        // Run the RPC with a SHORT-LIVED client clone, dropped before any
        // `ready`/adopt: a held pool handle blocks the Windows scratch rename.
        let attempt = {
            let client = match self.connect(&mut inner, &slot).await {
                Ok(conn) => conn.client.clone(),
                Err(err) => {
                    self.ensure_account(&mut inner, &slot).login = Login::PasswordNeeded(token);
                    return Err(err);
                }
            };
            tokio::time::timeout(LOGIN_RPC_TIMEOUT, client.check_password(token, password)).await
        };
        let result = match attempt {
            Ok(result) => result,
            Err(_) => {
                // Timed out: the password may have been accepted (response lost).
                if self.recover_password_attempt(&mut inner, &slot, saved_hint).await {
                    return self.ready(&mut inner, &slot).await;
                }
                return Err(UiError::new(
                    "NETWORK",
                    "Telegram did not respond in time; check the network or proxy",
                ));
            }
        };
        match result {
            Ok(_) => self.ready(&mut inner, &slot).await,
            Err(SignInError::InvalidPassword(token)) => {
                self.ensure_account(&mut inner, &slot).login = Login::PasswordNeeded(token);
                Err(UiError::new("PASSWORD_INVALID", "invalid password"))
            }
            // The attempt consumed the SRP token. It may still have authorized
            // the session (response lost): finish to Ready. Otherwise re-fetch
            // the password info and keep the password screen so the user is not
            // bounced back to a fresh QR / phone form.
            Err(err) => {
                if self.recover_password_attempt(&mut inner, &slot, saved_hint).await {
                    return self.ready(&mut inner, &slot).await;
                }
                Err(err.into())
            }
        }
    }

    /// After a consumed password token failed recoverably (or timed out), check
    /// whether the attempt actually authorized the session (its response was
    /// lost). Returns true so the caller finishes to Ready instead of asking for
    /// a password on an authorized key. Otherwise restores the password screen
    /// with fresh SRP parameters — or keeps `PasswordPending` when the probe
    /// itself failed transiently so a retry does not hit `WRONG_STAGE`.
    async fn recover_password_attempt(
        &self,
        inner: &mut Inner,
        slot: &str,
        saved_hint: Option<String>,
    ) -> bool {
        let client = match self.connect(inner, slot).await {
            Ok(connection) => connection.client.clone(),
            Err(_) => {
                self.ensure_account(inner, slot).login = Login::PasswordPending {
                    hint: saved_hint,
                };
                return false;
            }
        };
        if matches!(self.probe_authorized(&client).await, Ok(true)) {
            return true;
        }
        match self.probe_password(&client).await {
            Ok(Some(token)) => {
                self.ensure_account(inner, slot).login = Login::PasswordNeeded(token);
            }
            _ => {
                self.ensure_account(inner, slot).login = Login::PasswordPending {
                    hint: saved_hint,
                };
            }
        }
        false
    }

    pub async fn back_to_phone(&self) -> Result<UiState, UiError> {
        let mut inner = self.inner.lock().await;
        let slot = self.login_slot(&mut inner);
        // A scan may have finished while this command queued on the lock: the
        // slot is now an authorized account, not a login. Return its Ready
        // state instead of dragging it back to the phone form.
        if Self::slot_login_settled(&inner, &slot) {
            return self.state_locked(&mut inner).await;
        }
        // `Phone`, not `Idle`: an `Idle` account falls through `current_for`
        // into a fresh QR export, bouncing the user straight back to the QR
        // screen they just left.
        // Retire the QR poller left over from that screen: it would keep
        // polling, and a late scan would finish the QR login behind the
        // phone form the user just chose.
        self.qr_generation
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        if let Some(task) = inner.qr_task.take() {
            task.stop().await;
        }
        self.ensure_account(&mut inner, &slot).login = Login::Phone;
        self.state_locked(&mut inner).await
    }

    /// `login_qr`: the user picked the QR flow after the phone form (or a
    /// rejected code). Retires the pending phone login and exports a fresh QR.
    /// The export error is returned as-is: the initial `state()` swallows it to
    /// fall back to the phone form, but an explicit button press must say why
    /// (e.g. Telegram refusing the embedded api_id) instead of doing nothing.
    pub async fn login_qr(&self) -> Result<UiState, UiError> {
        let mut inner = self.inner.lock().await;
        if inner.keys.is_none() {
            return Ok(UiState::NeedKeys);
        }
        let slot = self.login_slot(&mut inner);
        // A scan may have finished while this command queued on the lock: the
        // slot is already authorized. Return Ready rather than export a QR
        // (which would answer Success and trap the user on the phone form).
        if Self::slot_login_settled(&inner, &slot) {
            return self.state_locked(&mut inner).await;
        }
        // `Idle`, not `Phone`: an Idle account exports a fresh QR instead of
        // returning the phone form. The export's generation bump retires any
        // poller left from an earlier QR.
        self.ensure_account(&mut inner, &slot).login = Login::Idle;
        if let Some(task) = inner.qr_task.take() {
            task.stop().await;
        }
        let (client, session) = {
            let connection = self.connect(&mut inner, &slot).await?;
            (connection.client.clone(), Arc::clone(&connection.session))
        };
        self.start_qr_login(&mut inner, &slot, client, session).await
    }

    /// The legacy single-account sign-out: the active account out of the
    /// server, out of the disk and out of the list.
    pub async fn sign_out(&self) -> Result<UiState, UiError> {
        let slot = {
            let inner = self.inner.lock().await;
            self.active_slot(&inner)?
        };
        self.logout_slot(&slot).await
    }

    /// `accounts_add`: opens a pending login slot and hands the login
    /// screens to it. The old keys-phone-code flow is unchanged; it simply
    /// writes into `pending-<n>` instead of the (not yet existing) account.
    pub async fn accounts_add(&self) -> Result<UiState, UiError> {
        let mut inner = self.inner.lock().await;
        if inner.adding.is_some() {
            return self.state_locked(&mut inner).await;
        }
        let data_dir = self.data_dir.clone();
        let (slot, home) = tauri::async_runtime::spawn_blocking(move || {
            let slot = next_pending(&data_dir)?;
            let home = account_dir(&data_dir, &slot);
            // Only roll back a directory this call created, never another
            // instance's pending login.
            std::fs::create_dir(&home)?;
            Ok::<_, UiError>((slot, home))
        })
        .await
        .map_err(UiError::internal)??;
        self.ensure_account(&mut inner, &slot);
        inner.adding = Some(slot.clone());
        let state = self.state_locked(&mut inner).await;
        // Setup can fail before a login screen exists (settings, SQLite, route).
        // A retry of an existing flow returned above. Once connected, preserve
        // any partial authorization for the usual retry/cancel path.
        if state.is_err()
            && inner.adding.as_deref() == Some(slot.as_str())
            && inner.accounts.get(&slot).is_some_and(|a| a.connection.is_none())
        {
            inner.adding = None;
            inner.accounts.remove(&slot);
            let accounts_root = self.data_dir.join(ACCOUNTS_DIR);
            let cleanup = tauri::async_runtime::spawn_blocking(move || {
                erase_account_dir(&home, &accounts_root)
            })
            .await
            .map_err(UiError::internal)
            .and_then(|result| result);
            if let Err(err) = cleanup {
                tracing::warn!(code = %err.code, "could not remove unused login directory");
            }
        }
        state
    }

    /// True while a pending `accounts_add` login is in progress and can be
    /// cancelled back to an existing account.
    pub async fn accounts_adding(&self) -> bool {
        let inner = self.inner.lock().await;
        inner.adding.is_some()
    }

    /// `accounts_cancel_add`: wipes the pending login and returns to the
    /// active account's screen.
    pub async fn accounts_cancel_add(&self) -> Result<UiState, UiError> {
        let mut inner = self.inner.lock().await;
        let Some(slot) = inner.adding.clone() else {
            return self.state_locked(&mut inner).await;
        };
        // Keep `inner.adding` set until `forget_account` succeeds so a transient
        // erase error remains retryable (`forget_account` clears `inner.adding`).
        self.forget_account(&mut inner, &slot).await?;
        self.state_locked(&mut inner).await
    }

    /// `accounts_switch`: the chosen account becomes the one every existing
    /// command addresses, connected if it was not yet.
    pub async fn accounts_switch(&self, slot: &str) -> Result<UiState, UiError> {
        validate_slot(slot)?;
        // Login scratch slots are not selectable accounts, even while a
        // pending account object is present in memory.
        if slot.starts_with(PENDING_PREFIX) {
            return Err(UiError::new("ACCOUNT_UNKNOWN", "no such account"));
        }
        if self.slot_hidden_async(slot).await? {
            return Err(UiError::new("ACCOUNT_HIDDEN", "аккаунт скрыт"));
        }
        let (slot_generation, registered) = {
            let inner = self.inner.lock().await;
            (self.lifecycle_gen(slot), inner.accounts.contains_key(slot))
        };
        let known_slots = if registered {
            Vec::new()
        } else {
            self.known_slots_async().await?
        };
        let mut inner = self.inner.lock().await;
        // Logout reserves the slot under this same lock, then releases it for
        // the remote request. Its old identity must not become active again.
        if self.is_logging_out(slot) {
            return Err(UiError::new("ACCOUNT_GONE", "Выполняется выход из аккаунта"));
        }
        if !inner.accounts.contains_key(slot)
            && (self.lifecycle_gen(slot) != slot_generation
                || !known_slots.iter().any(|known| known == slot))
        {
            return Err(UiError::new("ACCOUNT_UNKNOWN", "no such account"));
        }
        self.ensure_account(&mut inner, slot);
        // A-C2: resolve the target BEFORE committing active. current_for can
        // fail (is_authorized ok → fetch_me Err, or a connect error); committing
        // first left the backend on the target while the UI restored the
        // previous slot, so slot-less sends went to the wrong account. On error
        // inner.active (and the persisted choice) stay untouched.
        let previous_before = inner.active.clone();
        let state = self.current_for(&mut inner, slot).await?;
        // A resolved Ready may have adopted a scratch slot under its real id;
        // commit the adopted slot, not the scratch name that no longer exists.
        let committed = match &state {
            UiState::Ready { me } => me.id.to_string(),
            _ => slot.to_owned(),
        };
        if self.slot_hidden_async(&committed).await? {
            self.disconnect(&mut inner, &committed).await;
            if self.settings.snapshot().lazy_accounts {
                inner.lazy.insert(committed.clone());
            }
            if previous_before != committed && !previous_before.is_empty() {
                inner.active = previous_before.clone();
                inner.lazy.remove(previous_before.as_str());
                let (hidden_list, _) = self.security.hidden_and_safe_slots();
                if !hidden_list.iter().any(|h| h == &previous_before) {
                    self.settings.set_active_slot(&previous_before);
                }
            }
            inner.lazy_unread_cache.remove(committed.as_str());
            self.sync_window_active(&inner);
            return Err(UiError::new("ACCOUNT_HIDDEN", "аккаунт скрыт"));
        }
        let previous = previous_before;
        inner.active = committed.clone();
        // E1: the promoted account is live again (current_for connected it and
        // start_updates cleared the flag; clear it here too for the cached-me
        // and mid-login paths that do not reach start_updates).
        inner.lazy.remove(committed.as_str());
        inner.lazy_unread_cache.remove(committed.as_str());
        // E1: demote the previous active to lazy — drop its connection/update
        // task but keep its record and database for the unread sweep.
        if previous != committed {
            self.clear_notification_view();
        }
        if previous != committed && !previous.is_empty() {
            self.demote_to_lazy(&mut inner, &previous).await;
            inner.lazy_unread_cache.remove(previous.as_str());
        }
        self.sync_window_active(&inner);
        // Remember non-hidden accounts across launches; never persist a hidden
        // slot as active_slot so next launch starts masked.
        let (hidden_list, _) = self.security.hidden_and_safe_slots();
        if !hidden_list.iter().any(|h| h == &committed) {
            self.settings.set_active_slot(&committed);
        }
        // The newly active account starts a fresh dialog generation; other
        // accounts keep their own cursors untouched. The map lock is brief:
        // an in-flight page holds only its own per-slot cursor mutex.
        self.dialog_cursor
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(committed.as_str());
        // The tray total now spans the newly-live account and the demoted one's
        // cached unread; recompute so it is correct immediately after a switch.
        drop(inner);
        self.refresh_unread_async(false).await;
        Ok(state)
    }

    fn snapshot_accounts_list(
        &self,
        inner: &Inner,
        slots: &[String],
    ) -> (
        HashMap<String, bool>,
        HashMap<String, Db>,
        HashMap<String, i64>,
        HashMap<String, u64>,
    ) {
        let online: HashMap<String, bool> = inner
            .accounts
            .iter()
            .map(|(slot, account)| {
                (
                    slot.clone(),
                    // Online means the update task is alive and the
                    // connection last reported being up.
                    account.connection.as_ref().is_some_and(|conn| {
                        conn.update_task.is_some()
                            && conn.online.load(std::sync::atomic::Ordering::Relaxed)
                    }),
                )
            })
            .collect();
        let live: HashMap<String, Db> = inner
            .accounts
            .iter()
            .filter_map(|(slot, account)| {
                account
                    .connection
                    .as_ref()
                    .map(|conn| (slot.clone(), Arc::clone(&conn.db)))
            })
            .collect();
        let cached_lazy: HashMap<String, i64> = slots
            .iter()
            .filter(|slot| !live.contains_key(*slot))
            .filter_map(|slot| {
                inner
                    .lazy_unread_cache
                    .get(slot)
                    .map(|&count| (slot.clone(), count))
            })
            .collect();
        let slot_gens: HashMap<String, u64> = slots
            .iter()
            .map(|slot| (slot.clone(), self.lifecycle_gen(slot)))
            .collect();
        (online, live, cached_lazy, slot_gens)
    }

    fn build_accounts_list(
        data_dir: &Path,
        slots: Vec<String>,
        lock_ok: bool,
        online: HashMap<String, bool>,
        live: HashMap<String, Db>,
        cached_lazy: HashMap<String, i64>,
        slot_gens: HashMap<String, u64>,
    ) -> (Vec<AccountInfo>, Vec<(String, u64, i64)>) {
        let mut populated: Vec<(String, u64, i64)> = Vec::new();
        let mut list: Vec<AccountInfo> = slots
            .into_iter()
            .filter_map(|slot| {
                let home = account_dir(data_dir, &slot);
                // B9: a corrupt/missing account.json must not silently drop the
                // slot — recover a minimal identity from the session instead.
                let account = read_account_file(&home).or_else(|| fallback_account_file(&home, &slot))?;
                let count = |db: &Db| db.lock().ok().and_then(|conn| cache::unread_unmuted(&conn).ok());
                let unread = if let Some(db) = live.get(&slot) {
                    count(db).unwrap_or(0)
                } else if let Some(&cached) = cached_lazy.get(&slot) {
                    u32::try_from(cached.max(0)).unwrap_or(0)
                } else {
                    let unread = store::open_light(home.join(DB_FILE))
                        .ok()
                        .and_then(|db| count(&db));
                    if let (Some(unread_val), Some(&expected_gen)) = (unread, slot_gens.get(&slot)) {
                        if lock_ok {
                            populated.push((slot.clone(), expected_gen, i64::from(unread_val)));
                        }
                    }
                    unread.unwrap_or(0)
                };
                Some(AccountInfo {
                    online: online.get(&slot).copied().unwrap_or(false),
                    slot,
                    user_id: account.id,
                    name: account.name,
                    username: account.username,
                    phone: account.phone,
                    photo_id: account.photo_id,
                    unread,
                })
            })
            .collect();
        // Slots are user IDs, so this is a stable order for the drawer.
        list.sort_by_key(|account| account.user_id);
        (list, populated)
    }

    /// `accounts_list`: the accounts on disk, with per-account unread, never
    /// connecting the offline ones just to count.
    pub fn accounts_list(&self) -> Vec<AccountInfo> {
        let slots = self.visible_slots();
        // Live handles and cached lazy unread counts ride out of the lock so
        // SQLite I/O never runs while holding `self.inner`.
        let (lock_ok, online, live, cached_lazy, slot_gens) = match self.inner.try_lock() {
            Ok(inner) => {
                let (online, live, cached_lazy, slot_gens) =
                    self.snapshot_accounts_list(&inner, &slots);
                (true, online, live, cached_lazy, slot_gens)
            }
            // A busy login does not make the list wrong, only stale.
            Err(_) => (
                false,
                HashMap::new(),
                HashMap::new(),
                HashMap::new(),
                HashMap::new(),
            ),
        };
        let (list, populated) = Self::build_accounts_list(
            &self.data_dir,
            slots,
            lock_ok,
            online,
            live,
            cached_lazy,
            slot_gens,
        );
        if !populated.is_empty() {
            if let Ok(mut inner) = self.inner.try_lock() {
                self.commit_lazy_unread_cache(&mut inner, populated);
            }
        }
        list
    }

    /// Async `accounts_list` for IPC commands: awaits the manager lock for an
    /// accurate online/unread snapshot, then runs disk/SQLite reads on the
    /// blocking pool so a busy login never flashes accounts as offline.
    pub async fn accounts_list_async(&self) -> Vec<AccountInfo> {
        let slots = match self.visible_slots_async().await {
            Ok(slots) => slots,
            Err(err) => {
                tracing::warn!("could not enumerate accounts for listing: {}", err.message);
                return Vec::new();
            }
        };
        let (online, live, cached_lazy, slot_gens) = {
            let inner = self.inner.lock().await;
            self.snapshot_accounts_list(&inner, &slots)
        };
        let slot_gens_check = slot_gens.clone();
        let current_known: std::collections::HashSet<String> = slots.iter().cloned().collect();
        let data_dir = self.data_dir.clone();
        let (list, populated) = match tauri::async_runtime::spawn_blocking(move || {
            Self::build_accounts_list(&data_dir, slots, true, online, live, cached_lazy, slot_gens)
        })
        .await
        {
            Ok(res) => res,
            Err(err) => {
                tracing::warn!("accounts_list_async blocking task failed: {err}");
                return Vec::new();
            }
        };
        let valid_slots: std::collections::HashSet<String> = {
            let mut inner = self.inner.lock().await;
            if !populated.is_empty() {
                self.commit_lazy_unread_cache(&mut inner, populated);
            }
            list.iter()
                .filter(|row| {
                    let exists =
                        inner.accounts.contains_key(&row.slot) || current_known.contains(&row.slot);
                    let same_gen = slot_gens_check
                        .get(&row.slot)
                        .is_none_or(|&g| self.lifecycle_gen(&row.slot) == g);
                    exists && same_gen
                })
                .map(|row| row.slot.clone())
                .collect()
        };
        let visible_slots = match self
            .filter_visible_slots_async(valid_slots.into_iter().collect())
            .await
        {
            Ok(slots) => slots.into_iter().collect::<std::collections::HashSet<_>>(),
            Err(err) => {
                tracing::warn!("could not refresh account visibility: {}", err.message);
                return Vec::new();
            }
        };
        list.into_iter()
            .filter(|row| visible_slots.contains(&row.slot))
            .collect()
    }

    /// `accounts_logout`: server sign-out for the slot, then its directories
    /// are erased. If it was the active account, another becomes active (or
    /// the app is back at the phone screen).
    pub async fn accounts_logout(&self, slot: &str) -> Result<UiState, UiError> {
        validate_slot(slot)?;
        if self.slot_hidden_async(slot).await? {
            return Err(UiError::new("ACCOUNT_HIDDEN", "аккаунт скрыт"));
        }
        self.logout_slot(slot).await
    }

    pub fn visible_slots(&self) -> Vec<String> {
        let slots = self.known_slots();
        if self.security.is_revealed() {
            return slots;
        }
        slots
            .into_iter()
            .filter(|slot| !self.security.is_slot_hidden_now(slot))
            .collect()
    }

    pub async fn ensure_visible_active(&self) {
        if self.security.is_revealed() {
            return;
        }
        let active = {
            let inner = self.inner.lock().await;
            inner.active.clone()
        };
        if active.is_empty() || !self.slot_hidden_async(&active).await.unwrap_or(true) {
            return;
        }
        let (_, safe_slot) = self.security.hidden_and_safe_slots();
        let visible = match self.visible_slots_async().await {
            Ok(visible) => visible,
            Err(err) => {
                tracing::warn!("could not enumerate visible accounts: {}", err.message);
                return;
            }
        };
        let mut candidates = Vec::new();
        if let Some(safe) = safe_slot.filter(|s| visible.iter().any(|v| v == s)) {
            candidates.push(safe);
        }
        for slot in visible {
            if !candidates.contains(&slot) {
                candidates.push(slot);
            }
        }
        for candidate in candidates {
            if self.accounts_switch(&candidate).await.is_ok() {
                return;
            }
        }
        let active_hidden = self.slot_hidden_async(&active).await.unwrap_or(true);
        let mut inner = self.inner.lock().await;
        if inner.active != active || !active_hidden {
            return;
        }
        self.clear_notification_view();
        self.demote_to_lazy(&mut inner, &active).await;
        inner.active.clear();
        self.sync_window_active(&inner);
    }

    pub async fn panic_wipe_hidden(&self) -> (Vec<String>, Vec<String>) {
        let security = Arc::clone(&self.security);
        let (hidden_slots, safe_slot) = match tauri::async_runtime::spawn_blocking(move || {
            security.hidden_and_safe_slots()
        })
        .await
        {
            Ok(snapshot) => snapshot,
            Err(err) => {
                tracing::error!("panic wipe could not read hidden account list: {err}");
                return (Vec::new(), Vec::new());
            }
        };
        let known_slots = match self.known_slots_async().await {
            Ok(slots) => slots,
            Err(err) => {
                tracing::error!("panic wipe could not enumerate account directories: {}", err.message);
                return (Vec::new(), hidden_slots);
            }
        };
        let mut wiped = Vec::new();
        let mut failed_slots = Vec::new();
        for slot in &hidden_slots {
            // Check under `inner` whether the slot is already absent so a concurrent
            // login cannot race between the check and clearing privacy/hidden metadata.
            enum AbsentSlotOutcome {
                Present,
                Wiped,
                Failed,
            }
            let absent_outcome = {
                let inner = self.inner.lock().await;
                if !inner.accounts.contains_key(slot)
                    && !known_slots.iter().any(|known| known == slot)
                {
                    let config_dir = self.config_dir.clone();
                    let settings = Arc::clone(&self.settings);
                    let security = Arc::clone(&self.security);
                    let app = self.app.get().cloned();
                    let slot_owned = slot.clone();
                    match tauri::async_runtime::spawn_blocking(move || {
                        crate::profile_migration::exclude_slot_from_migration(
                            &config_dir,
                            &slot_owned,
                        )?;
                        if let Some(app) = app {
                            use tauri::Manager;
                            if let Some(vault) = app.try_state::<crate::vault::SecretVault>() {
                                if let Err(err) = vault.wipe_slot(&slot_owned) {
                                    tracing::error!(
                                        slot = %slot_owned,
                                        "panic wipe could not clear SecretVault entries for absent slot: {}",
                                        err.message
                                    );
                                    return Err(err);
                                }
                            }
                        }
                        settings.forget_account_settings(&slot_owned)?;
                        security.remove_wiped_hidden_slots(std::slice::from_ref(&slot_owned))
                    })
                    .await
                    .map_err(UiError::internal)
                    .and_then(|result| result)
                    {
                        Ok(()) => AbsentSlotOutcome::Wiped,
                        Err(err) => {
                            tracing::error!(
                                "failed clearing absent panic-wiped slot {slot}: {}",
                                err.message
                            );
                            AbsentSlotOutcome::Failed
                        }
                    }
                } else {
                    AbsentSlotOutcome::Present
                }
            };
            match absent_outcome {
                AbsentSlotOutcome::Wiped => {
                    wiped.push(slot.clone());
                    continue;
                }
                AbsentSlotOutcome::Failed => {
                    failed_slots.push(slot.clone());
                    continue;
                }
                AbsentSlotOutcome::Present => {}
            }
            match self.logout_slot_checked(slot, true).await {
                Ok((_, true)) => {
                    wiped.push(slot.clone());
                }
                Ok((_, false)) => {
                    tracing::error!(
                        "panic wipe superseded or slot {slot} still exists; keeping hidden protection"
                    );
                    failed_slots.push(slot.clone());
                }
                Err(err) => {
                    tracing::error!("panic wipe failed for slot {slot}: {}", err.message);
                    failed_slots.push(slot.clone());
                }
            }
        }
        if let Some(safe) = safe_slot {
            if known_slots.iter().any(|known| known == &safe) {
                let _ = self.accounts_switch(&safe).await;
            }
        }
        self.ensure_visible_active().await;
        match self.visible_slots_async().await {
            Ok(slots) => updates::set_account_count(slots.len()),
            Err(err) => tracing::warn!("could not refresh visible account count: {}", err.message),
        }
        self.recompute_unread();
        (wiped, failed_slots)
    }

    /// Coalesced logout coordinator for `slot`: concurrent calls for the same
    /// `(slot, generation)` share a single remote revoke + local erase.
    async fn logout_slot(&self, slot: &str) -> Result<UiState, UiError> {
        self.logout_slot_checked(slot, false)
            .await
            .map(|(state, _)| state)
    }

    /// Returns `(next_state, actually_erased)`. `actually_erased` is `false` when
    /// `slot` was recycled into a newer incarnation while remote revocation ran.
    /// When `clear_hidden_on_erase` is true, privacy settings and hidden-slot
    /// protection are cleared atomically while still holding `self.inner`, so a
    /// concurrent login reusing `slot` cannot have its metadata wiped.
    async fn logout_slot_checked(
        &self,
        slot: &str,
        clear_hidden_on_erase: bool,
    ) -> Result<(UiState, bool), UiError> {
        loop {
            let (expected_gen, role) = {
                let _inner = self.inner.lock().await;
                if clear_hidden_on_erase {
                    // Persist migration exclusion BEFORE acquiring/joining logout so even if
                    // a panic wipe joins an ordinary logout leader and crashes mid-erase,
                    // legacy migration can never resurrect the wiped account.
                    let config_dir = self.config_dir.clone();
                    let slot_owned = slot.to_owned();
                    tauri::async_runtime::spawn_blocking(move || {
                        crate::profile_migration::exclude_slot_from_migration(
                            &config_dir,
                            &slot_owned,
                        )
                    })
                    .await
                    .map_err(UiError::internal)??;
                }
                let expected_gen = self.lifecycle_gen(slot);
                (expected_gen, self.acquire_logout(slot, expected_gen))
            };
            match role {
                LogoutRole::Waiter {
                    done,
                    outcome,
                    guard,
                } => {
                    let notified = done.notified();
                    tokio::pin!(notified);
                    notified.as_mut().enable();
                    let still_active = {
                        let map = self
                            .logging_out
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        map.get(slot).is_some_and(|entry| {
                            entry.generation == expected_gen && Arc::ptr_eq(&entry.done, &done)
                        })
                    };
                    if still_active {
                        notified.await;
                    }
                    drop(guard);
                    let result = outcome
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .clone();
                    match result {
                        Some(Ok(())) => {
                            let known_slots = self.known_slots_async().await?;
                            let mut inner = self.inner.lock().await;
                            let erased = !inner.accounts.contains_key(slot)
                                && !known_slots.iter().any(|known| known == slot);
                            return Ok((self.state_locked(&mut inner).await?, erased));
                        }
                        Some(Err(err)) => return Err(err),
                        None => continue,
                    }
                }
                LogoutRole::Leader { outcome, guard } => {
                    // A-M2: best-effort remote revocation OUTSIDE the lock,
                    // then the unconditional local teardown.
                    let _ = self.revoke_remote(slot, expected_gen).await;
                    // The page may hold the SQLite handle; the erase below must
                    // not race it. Lock order: dialog_cursor -> inner -> local_db_locks.
                    let _slot_page = self.hold_slot_cursor(slot).await;
                    let mut inner = self.inner.lock().await;
                    if self.lifecycle_gen(slot) != expected_gen {
                        // Recycled while the revocation ran: the old incarnation
                        // is already gone; do not tear down its replacement.
                        *outcome
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(Ok(()));
                        drop(guard);
                        return Ok((self.state_locked(&mut inner).await?, false));
                    }
                    let res = self
                        .logout_locked(&mut inner, slot, clear_hidden_on_erase)
                        .await;
                    *outcome
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(res.clone());
                    drop(guard);
                    res?;
                    return Ok((self.state_locked(&mut inner).await?, true));
                }
            }
        }
    }

    /// The tray/title-bar number: unread in unmuted dialogs, summed over
    /// every account on disk. Test seam — production goes through
    /// `refresh_unread`, which also pushes the tray/title updates.
    #[cfg(test)]
    pub fn unread_total(&self) -> u32 {
        let slots = self.known_slots();
        let snapshot = match self.inner.try_lock() {
            Ok(inner) => self.prepare_unread_snapshot(&inner, &slots, false, false),
            Err(_) => UnreadSnapshot {
                live: Vec::new(),
                cached_counts: Vec::new(),
                lazy_to_read: slots.into_iter().map(|slot| (slot, 0)).collect(),
            },
        };
        evaluate_unread_snapshot_parts(&self.data_dir, snapshot).0
    }

    fn prepare_unread_snapshot(
        &self,
        inner: &Inner,
        slots: &[String],
        exclude_active: bool,
        use_cache: bool,
    ) -> UnreadSnapshot {
        let active = if exclude_active {
            inner.active.as_str()
        } else {
            ""
        };
        let slot_set: std::collections::HashSet<&str> = slots.iter().map(String::as_str).collect();
        let mut live = Vec::new();
        let mut live_slots = std::collections::HashSet::new();
        for (slot, account) in &inner.accounts {
            if !slot_set.contains(slot.as_str()) {
                continue;
            }
            if exclude_active && slot == active {
                continue;
            }
            if let Some(connection) = account.connection.as_ref() {
                live_slots.insert(slot.as_str());
                live.push((slot.clone(), Arc::clone(&connection.db)));
            }
        }
        let mut cached_counts = Vec::new();
        let mut lazy_to_read = Vec::new();
        for slot in slots {
            if (exclude_active && slot == active) || live_slots.contains(slot.as_str()) {
                continue;
            }
            if use_cache {
                if let Some(&cached) = inner.lazy_unread_cache.get(slot) {
                    cached_counts.push((slot.clone(), u32::try_from(cached.max(0)).unwrap_or(u32::MAX)));
                    continue;
                }
            }
            lazy_to_read.push((slot.clone(), self.lifecycle_gen(slot)));
        }
        UnreadSnapshot {
            live,
            cached_counts,
            lazy_to_read,
        }
    }

    fn commit_lazy_unread_cache(&self, inner: &mut Inner, updates: Vec<(String, u64, i64)>) {
        for (slot, expected_gen, count) in updates {
            if self.lifecycle_gen(&slot) != expected_gen || self.is_logging_out(&slot) {
                continue;
            }
            let is_live = inner
                .accounts
                .get(&slot)
                .and_then(|account| account.connection.as_ref())
                .is_some();
            if is_live || !account_dir(&self.data_dir, &slot).is_dir() {
                continue;
            }
            inner.lazy_unread_cache.insert(slot, count);
        }
    }

    /// Combine the window's active account with cached or live background counts.
    /// A switch or a newer sweep supersedes the snapshot, including its cache writes.
    pub(crate) async fn publish_window_unread(
        &self,
        unread: u32,
        expected_slot: Option<&str>,
    ) -> Option<u32> {
        use std::sync::atomic::Ordering;
        // This is an async hot path. Account enumeration and the first
        // security.json read must stay on the blocking pool; a corrupt or
        // unreadable security store remains fail-closed via the async helper.
        let slots = self.visible_slots_async().await.ok()?;
        let (active, snapshot, seq) = {
            let inner = self.inner.lock().await;
            if expected_slot.is_some_and(|slot| slot != inner.active)
                || !slots.contains(&inner.active)
            {
                return None;
            }
            let seq = self.unread_sweep_seq.fetch_add(1, Ordering::AcqRel).wrapping_add(1);
            (inner.active.clone(), self.prepare_unread_snapshot(&inner, &slots, true, true), seq)
        };
        let data_dir = self.data_dir.clone();
        let Ok((others, populated, counts)) = tauri::async_runtime::spawn_blocking(move || {
            evaluate_unread_snapshot_parts(&data_dir, snapshot)
        }).await else {
            self.schedule_unread_retry(true);
            return None;
        };
        let total = unread.saturating_add(others);
        let mut inner = self.inner.lock().await;
        if inner.active != active || self.unread_sweep_seq.load(Ordering::Acquire) != seq {
            return None;
        }
        self.commit_lazy_unread_cache(&mut inner, populated);
        if let Some(app) = self.app_handle() {
            crate::mem::UNREAD.store(total, Ordering::Relaxed);
            crate::tray::background_counts(&app, &counts);
            drop(inner);
            crate::tray::refresh_unread(&app);
        }
        Some(total)
    }

    /// Points every account's sink at the window's channel (the one
    /// `subscribe` received). Accounts created later pick it up in
    /// `ensure_account`.
    pub async fn attach_ui(&self, channel: tauri::ipc::Channel<Vec<crate::updates::UiEventEnvelope>>) {
        let inner = self.inner.lock().await;
        self.window_channel.lock().replace(channel.clone());
        for account in inner.accounts.values() {
            account.ui.attach(channel.clone());
        }
        self.sync_window_active(&inner);
    }

    pub fn set_active_chat(&self, peer_id: Option<i64>) {
        let view = crate::updates::ActiveView::new(peer_id, None);
        *self.desired_active_view.write() = view;
        if let Ok(inner) = self.inner.try_lock() {
            if let Some(slot) = inner.accounts.get(&inner.active) {
                slot.ui.set_active_view(view);
            }
        }
    }

    pub(crate) async fn set_active_chat_async(
        &self,
        view: crate::updates::ActiveView,
        expected_slot: Option<&str>,
    ) -> Option<String> {
        let inner = self.inner.lock().await;
        // Rejected updates must also leave that account's Windows notifications alone.
        if expected_slot.is_some_and(|expected| inner.active != expected) {
            return None;
        }
        *self.desired_active_view.write() = view;
        if let Some(slot) = inner.accounts.get(&inner.active) {
            slot.ui.set_active_view(view);
        }
        Some(inner.active.clone())
    }

    /// Runs a local SQLite operation against `slot`'s database without waking a
    /// sleeping (`lazyAccounts`) slot. Preserves the `cursor -> inner` lock
    /// order so a concurrent logout/erase never races an open handle, and
    /// opens sleeping databases with `SQLITE_OPEN_READ_WRITE` (never `CREATE`).
    pub async fn with_slot_db_local<T>(
        &self,
        slot: Option<&str>,
        f: impl FnOnce(&mut rusqlite::Connection) -> Result<T, UiError> + Send + 'static,
    ) -> Result<T, UiError>
    where
        T: Send + 'static,
    {
        self.with_slot_db_local_inner(slot, f, false).await
    }

    /// Internal account-local maintenance for rollback of a setting change
    /// that began while the account was visible. Keeps all registration and
    /// lifecycle guards, but permits the target to become masked mid-operation.
    pub(crate) async fn with_slot_db_local_even_if_hidden<T>(
        &self,
        slot: Option<&str>,
        f: impl FnOnce(&mut rusqlite::Connection) -> Result<T, UiError> + Send + 'static,
    ) -> Result<T, UiError>
    where
        T: Send + 'static,
    {
        self.with_slot_db_local_inner(slot, f, true).await
    }

    async fn with_slot_db_local_inner<T>(
        &self,
        slot: Option<&str>,
        f: impl FnOnce(&mut rusqlite::Connection) -> Result<T, UiError> + Send + 'static,
        allow_hidden: bool,
    ) -> Result<T, UiError>
    where
        T: Send + 'static,
    {
        let slot = match slot {
            Some(s) => s.to_owned(),
            None => self.active_slot_name().await,
        };
        validate_slot(&slot)?;
        if !allow_hidden && self.slot_hidden_async(&slot).await? {
            return Err(UiError::new("ACCOUNT_GONE", "the account is not available"));
        }

        // Exact lock order: cursor -> inner -> local_db_locks. Pre-check slot
        // eligibility before inserting a `Weak` entry into `local_db_locks` so
        // probing arbitrary unregistered slots leaves the map untouched.
        let _slot_cursor = self.hold_slot_cursor(&slot).await;
        let slot_dir_exists = tokio::fs::metadata(account_dir(&self.data_dir, &slot))
            .await
            .is_ok_and(|metadata| metadata.is_dir());

        {
            let inner = self.inner.lock().await;
            let registered = !self.is_logging_out(&slot)
                && !slot.starts_with(PENDING_PREFIX)
                && (slot_dir_exists
                    || inner.accounts.contains_key(&slot)
                    || inner.lazy.contains(&slot)
                    || inner.adding.as_deref() == Some(slot.as_str()));
            if !registered {
                return Err(UiError::new("ACCOUNT_GONE", "the account is not available"));
            }
        }

        let (_slot_db, expected_gen, live_db) = loop {
            let slot_db = self.lock_slot_db(&slot).await;
            let slot_dir_exists = tokio::fs::metadata(account_dir(&self.data_dir, &slot))
                .await
                .is_ok_and(|metadata| metadata.is_dir());
            let hidden = !allow_hidden && self.slot_hidden_async(&slot).await?;
            if let Ok(inner) = self.inner.try_lock() {
                let registered = !self.is_logging_out(&slot)
                    && !slot.starts_with(PENDING_PREFIX)
                    && (slot_dir_exists
                        || inner.accounts.contains_key(&slot)
                        || inner.lazy.contains(&slot)
                        || inner.adding.as_deref() == Some(slot.as_str()));
                if !registered || hidden {
                    return Err(UiError::new("ACCOUNT_GONE", "the account is not available"));
                }
                let expected_gen = self.lifecycle_gen(&slot);
                let live_db = inner
                    .accounts
                    .get(&slot)
                    .and_then(|account| account.connection.as_ref())
                    .map(|connection| Arc::clone(&connection.db));
                break (slot_db, expected_gen, live_db);
            }
            drop(slot_db);
            drop(self.inner.lock().await);
        };

        let db_path = account_dir(&self.data_dir, &slot).join(DB_FILE);
        let slot_owned = slot.clone();
        let slot_lifecycle = Arc::clone(&self.slot_lifecycle);
        let logging_out = Arc::clone(&self.logging_out);
        let is_current = move || -> bool {
            let logging = logging_out
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .get(&slot_owned)
                .is_some_and(|entry| entry.generation == expected_gen);
            if logging {
                return false;
            }
            let gen_seq = slot_lifecycle
                .read()
                .get(&slot_owned)
                .copied()
                .unwrap_or(0);
            gen_seq == expected_gen
        };

        tokio::task::spawn_blocking(move || -> Result<T, UiError> {
            let _slot_db = _slot_db;
            if !is_current() {
                return Err(UiError::new("ACCOUNT_GONE", "the account is not available"));
            }
            if let Some(db) = live_db {
                let mut conn = db
                    .lock()
                    .map_err(|_| UiError::internal("database mutex poisoned"))?;
                if !is_current() {
                    return Err(UiError::new("ACCOUNT_GONE", "the account is not available"));
                }
                return f(&mut conn);
            }
            if !db_path.is_file() {
                return Err(UiError::new(
                    "ACCOUNT_GONE",
                    "the account database does not exist",
                ));
            }
            let mut conn = match rusqlite::Connection::open_with_flags(
                &db_path,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE
                    | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
            ) {
                Ok(conn) => conn,
                Err(err) => {
                    if !db_path.is_file() || !is_current() {
                        return Err(UiError::new(
                            "ACCOUNT_GONE",
                            "the account database does not exist",
                        ));
                    }
                    return Err(UiError::internal(err));
                }
            };
            let _ = conn.busy_timeout(Duration::from_secs(5));
            crate::store::ensure_migrated(&mut conn).map_err(UiError::internal)?;
            if !is_current() {
                drop(conn);
                return Err(UiError::new("ACCOUNT_GONE", "the account is not available"));
            }
            let res = f(&mut conn);
            drop(conn);
            res
        })
        .await
        .map_err(UiError::internal)?
    }

    pub async fn list_local_message_pins(
        &self,
        slot: Option<&str>,
        peer_id: i64,
    ) -> Result<Vec<cache::LocalMessagePin>, UiError> {
        self.with_slot_db_local(slot, move |conn| {
            cache::list_local_message_pins(conn, peer_id).map_err(UiError::internal)
        })
        .await
    }

    pub async fn set_local_message_pin(
        &self,
        slot: Option<&str>,
        peer_id: i64,
        message_id: i32,
        pinned: bool,
    ) -> Result<(), UiError> {
        let now_sec = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        self.with_slot_db_local(slot, move |conn| {
            cache::set_local_message_pin(conn, peer_id, message_id, pinned, now_sec)
        })
        .await
    }

    pub async fn clear_local_message_pins(
        &self,
        slot: Option<&str>,
        peer_id: i64,
    ) -> Result<(), UiError> {
        self.with_slot_db_local(slot, move |conn| {
            cache::clear_local_message_pins(conn, peer_id).map_err(UiError::internal)
        })
        .await
    }

    // ---- internals ------------------------------------------------------

    /// The slot's current lifecycle generation (0 until first bumped).
    pub(crate) fn lifecycle_gen(&self, slot: &str) -> u64 {
        self.slot_lifecycle
            .read()
            .get(slot)
            .copied()
            .unwrap_or(0)
    }

    pub(crate) fn slot_generation_guard(
        &self,
        slot: &str,
        generation: u64,
    ) -> SlotGenerationGuard {
        SlotGenerationGuard {
            lifecycle: Arc::clone(&self.slot_lifecycle),
            logging_out: Arc::clone(&self.logging_out),
            slot: slot.to_owned(),
            generation,
        }
    }

    /// Atomically verifies `slot`'s lifecycle generation and returns or
    /// initializes its `DialogCursor` under `slot_lifecycle` -> `dialog_cursor`
    /// so a late insert after `bump_lifecycle` is impossible.
    pub(crate) fn get_or_init_dialog_cursor(
        &self,
        slot: &str,
        generation: u64,
        reset: bool,
        init: impl FnOnce(u64) -> DialogCursor,
    ) -> Result<Arc<tokio::sync::Mutex<DialogCursor>>, UiError> {
        let lifecycle = self.slot_lifecycle.read();
        let current_gen = lifecycle.get(slot).copied().unwrap_or(0);
        if current_gen != generation {
            return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
        }
        let mut cursors = self
            .dialog_cursor
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if reset || !cursors.contains_key(slot) {
            let dialog_gen = self
                .dialog_generation
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
                + 1;
            cursors.insert(
                slot.to_owned(),
                Arc::new(tokio::sync::Mutex::new(init(dialog_gen))),
            );
        }
        Ok(Arc::clone(&cursors[slot]))
    }

    /// Retires every Handle/long-task captured for `slot` before this point:
    /// called on forget/logout and when an adopt moves the account away.
    ///
    /// Lock order: `slot_lifecycle` -> slot-scoped cache mutexes, so guarded
    /// cache writes cannot interleave an insert after the purge.
    pub(crate) fn bump_lifecycle(&self, slot: &str) {
        let mut map = self.slot_lifecycle.write();
        let generation = {
            let entry = map.entry(slot.to_owned()).or_insert(0);
            *entry += 1;
            *entry
        };
        crate::actions::forget_staged_slot(slot, generation);
        {
            self.reaction_state
                .write()
                .retain(|(cached_slot, _), _| cached_slot != slot);
        }
        self.dialog_cursor
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(slot);
        self.thumbnail_writes.lock().unwrap_or_else(|e| e.into_inner()).remove(slot);
        self.storage_breakdowns.lock().unwrap_or_else(|e| e.into_inner()).retain(|(cached_slot, _), _| cached_slot != slot);
        crate::ai_tools::forget_slot(slot);
        crate::inline_bots::forget_slot(slot);
        crate::chats::clear_birthday_cache(slot);
        crate::stickers::forget_picker_slot(slot);
        if let Some(app) = self.app.get() {
            use tauri::Manager;
            if let Some(checkouts) = app.try_state::<crate::signed_gifts::GiftCheckouts>() {
                checkouts.forget_slot(slot);
            }
        }
        self.offline_warmup.lock().unwrap_or_else(|e| e.into_inner()).forget_slot(slot);
        self.thumb_preloads.forget_slot(slot);
        crate::cleaner::cleaner_cancel(Some(slot));
        crate::media_stream::forget_slot(slot);
        crate::local_channels::forget_slot(slot);
        crate::actions::forget_search_cursors_for_slot(slot);
        if let Some(app) = self.app.get() {
            use tauri::Manager;
            if let Some(profile_media) = app.try_state::<crate::profile_media::ProfileMedia>() {
                profile_media.forget_slot(slot, generation);
            }
        }
    }

    /// Enters or joins the active logout coordinator for `(slot, generation)`.
    fn acquire_logout<'a>(&'a self, slot: &'a str, generation: u64) -> LogoutRole<'a> {
        let mut map = self
            .logging_out
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(entry) = map.get_mut(slot) {
            if entry.generation == generation {
                entry.holders += 1;
                let done = Arc::clone(&entry.done);
                let outcome = Arc::clone(&entry.outcome);
                return LogoutRole::Waiter {
                    done: Arc::clone(&done),
                    outcome,
                    guard: LoggingOutGuard {
                        tg: self,
                        slot,
                        generation,
                        is_leader: false,
                        done,
                    },
                };
            }
        }
        let done = Arc::new(tokio::sync::Notify::new());
        let outcome = Arc::new(std::sync::Mutex::new(None));
        map.insert(
            slot.to_owned(),
            LogoutEntry {
                generation,
                holders: 1,
                done: Arc::clone(&done),
                outcome: Arc::clone(&outcome),
            },
        );
        LogoutRole::Leader {
            outcome,
            guard: LoggingOutGuard {
                tg: self,
                slot,
                generation,
                is_leader: true,
                done,
            },
        }
    }

    #[cfg(test)]
    fn mark_logging_out(&self, slot: &str) {
        let generation = self.lifecycle_gen(slot);
        self.logging_out
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(
                slot.to_owned(),
                LogoutEntry {
                    generation,
                    holders: 1,
                    done: Arc::new(tokio::sync::Notify::new()),
                    outcome: Arc::new(std::sync::Mutex::new(None)),
                },
            );
    }

    #[cfg(test)]
    fn clear_logging_out(&self, slot: &str) {
        let removed = self
            .logging_out
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(slot);
        if let Some(entry) = removed {
            entry.done.notify_waiters();
        }
    }

    /// Serializes local SQLite open/migrate/query operations on `slot` against
    /// `forget_account` directory deletion, including for sleeping slots where
    /// `dialog_cursor` has no entry. Expired `Weak` entries are pruned on entry
    /// so bursts of unique slots leave both length and capacity bounded.
    pub(crate) async fn lock_slot_db(&self, slot: &str) -> tokio::sync::OwnedMutexGuard<()> {
        let mutex = {
            let mut locks = self
                .local_db_locks
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            locks.retain(|_, weak| weak.strong_count() > 0);
            if locks.capacity() > 32 && locks.len() * 4 < locks.capacity() {
                locks.shrink_to_fit();
            }
            if let Some(existing) = locks.get(slot).and_then(std::sync::Weak::upgrade) {
                existing
            } else {
                let fresh = Arc::new(tokio::sync::Mutex::new(()));
                locks.insert(slot.to_owned(), Arc::downgrade(&fresh));
                fresh
            }
        };
        mutex.lock_owned().await
    }

    /// Waits until this account's in-flight dialog page (if any) finishes.
    /// That page holds the account's SQLite handle for its whole duration, and
    /// Windows refuses to remove a directory with an open file. Called OUTSIDE
    /// `inner`, so only this account waits; other accounts keep working.
    async fn hold_slot_cursor(&self, slot: &str) -> Option<tokio::sync::OwnedMutexGuard<DialogCursor>> {
        let cursor = {
            let cursors = self
                .dialog_cursor
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            cursors.get(slot).map(std::sync::Arc::clone)
        }?;
        Some(cursor.lock_owned().await)
    }

    fn is_logging_out(&self, slot: &str) -> bool {
        let current_gen = self.lifecycle_gen(slot);
        self.logging_out
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(slot)
            .is_some_and(|entry| entry.generation == current_gen)
    }

    /// True when `slot` is a valid registered account (not a pending login and
    /// not currently logging out). Allows reading cached avatars on disk for
    /// sleeping lazy slots without waking or connecting them.
    pub(crate) fn is_registered_slot(&self, slot: &str) -> Result<bool, UiError> {
        validate_slot(slot)?;
        if slot.starts_with(PENDING_PREFIX) || self.is_logging_out(slot) {
            return Ok(false);
        }
        if account_dir(&self.data_dir, slot).is_dir() {
            return Ok(true);
        }
        Ok(self
            .inner
            .try_lock()
            .is_ok_and(|inner| inner.accounts.contains_key(slot)))
    }

    /// Whether a captured `(slot, generation)` still names the live account.
    /// Long-running downloads/uploads/media copies check this after every
    /// await before touching the account's files: once a logout or adopt bumps
    /// the generation they no-op instead of recreating an erased tree (A-C3).
    pub fn slot_is_current(&self, slot: &str, generation: u64) -> bool {
        self.lifecycle_gen(slot) == generation
    }

    pub(crate) fn register_file_viewer(
        &self,
        slot: &str,
        peer_id: i64,
        message_id: i32,
        channel_id: u32,
    ) -> Result<FileViewer<'_>, UiError> {
        let generation = self.lifecycle_gen(slot);
        let key = FileKey {
            slot: slot.to_owned(),
            generation,
            peer_id,
            message_id,
        };
        let mut viewers = self.file_viewers.lock();
        let std::collections::hash_map::Entry::Vacant(entry) = viewers.entry(channel_id) else {
            return Err(UiError::internal("duplicate download channel"));
        };
        let token = Arc::new(crate::download::CancelToken::new());
        entry.insert((key, Arc::clone(&token)));
        Ok(FileViewer {
            tg: self,
            channel_id,
            generation,
            token,
        })
    }

    pub(crate) fn cancel_file_viewer(
        &self,
        slot: &str,
        peer_id: i64,
        message_id: i32,
        channel_id: u32,
    ) -> bool {
        let generation = self.lifecycle_gen(slot);
        let viewers = self.file_viewers.lock();
        let Some((key, token)) = viewers.get(&channel_id) else {
            return false;
        };
        if key.slot != slot
            || key.generation != generation
            || key.peer_id != peer_id
            || key.message_id != message_id
            || token.is_cancelled()
        {
            return false;
        }
        token.cancel();
        true
    }

    /// Legacy callers without a channel can only withdraw the newest interest.
    pub fn cancel_download(&self, slot: &str, peer_id: i64, message_id: i32) -> bool {
        self.file_flight_for(slot, peer_id, message_id)
            .is_some_and(|flight| flight.cancel_one())
    }

    /// Cancels every in-flight download of a slot (logout/forget): the tasks
    /// still hold permits until they notice, and noticing must not wait out
    /// the chunk timeout on an account that is already gone.
    pub fn cancel_slot_downloads(&self, slot: &str) {
        for (key, token) in self.file_viewers.lock().values() {
            if key.slot == slot {
                token.cancel();
            }
        }
        let flights: Vec<Arc<FileFlight>> = {
            let flights = self
                .file_flights
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            flights
                .iter()
                .filter(|(key, _)| key.slot == slot)
                .map(|(_, flight)| Arc::clone(flight))
                .collect()
        };
        for flight in flights {
            let callers = flight.callers.lock().unwrap_or_else(|e| e.into_inner());
            flight.cancel.cancel();
            for token in callers.iter() {
                token.cancel();
            }
        }
    }

    /// A local history read must never wake a sleeping account or connect to
    /// Telegram. Capture the database and moderation state under the same lock.
    pub(crate) async fn active_history_context(
        &self,
        slot: &str,
    ) -> Result<(u64, Db, Arc<UiSink>), UiError> {
        validate_slot(slot)?;
        let hidden = self.slot_hidden_async(slot).await?;
        let inner = self.inner.lock().await;
        let unavailable = || UiError::new("ACCOUNT_GONE", "the account is not available");
        if inner.active != slot
            || inner.lazy.contains(slot)
            || self.is_logging_out(slot)
            || hidden
        {
            return Err(unavailable());
        }
        let account = inner.accounts.get(slot).ok_or_else(unavailable)?;
        let connection = account
            .connection
            .as_ref()
            .filter(|c| c.me.is_some())
            .ok_or_else(unavailable)?;
        Ok((
            self.lifecycle_gen(slot),
            Arc::clone(&connection.db),
            Arc::clone(&account.ui),
        ))
    }

    /// The active slot's name ("" when nobody is signed in). The cancel
    /// command must work without a live connection, so this never errors.
    pub async fn active_slot_name(&self) -> String {
        self.inner.lock().await.active.clone()
    }

    /// The next per-connection sequence value (monotonic across all slots).
    fn next_connection_seq(&self) -> u64 {
        self.connection_seq
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            + 1
    }

    /// Whether `slot`'s live connection is still the one captured earlier (same
    /// connection sequence AND session). After a lock reacquire a logout/re-add
    /// or a supervisor/proxy rebuild may have replaced it; a stale task must
    /// then neither write identity/files nor disconnect the replacement (A-M1).
    fn connection_is_current(
        &self,
        inner: &Inner,
        slot: &str,
        generation: u64,
        session: &Arc<SqliteSession>,
    ) -> bool {
        inner
            .accounts
            .get(slot)
            .and_then(|account| account.connection.as_ref())
            .is_some_and(|connection| {
                connection.generation == generation && Arc::ptr_eq(&connection.session, session)
            })
    }

    /// Drops every per-slot queue entry on forget/logout so detached uploads,
    /// picture batches and offline packets cannot outlive the account (A-C3).
    /// Removing a picture batch drops its waiters' senders, so callers error
    /// out instead of hanging on a fetch that will never be delivered.
    /// In-flight viewer downloads of the slot are cancelled too.
    fn purge_slot_queues(&self, slot: &str) {
        crate::updates::cancel_media_copies(slot);
        self.cancel_slot_downloads(slot);
        self.uploads
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .retain(|(owner, _), _| owner.as_str() != slot);
        self.image_batches
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .retain(|(owner, _, _), _| owner.as_str() != slot);
        // Single-flight registries: an erased account must not leave waiters
        // (or cached results) that the next account could join.
        self.media_flights
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .retain(|key, _| key.slot() != slot);
        self.emoji_batches
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .retain(|(owner, _), _| owner.as_str() != slot);
        self.file_flights
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .retain(|key, _| key.slot.as_str() != slot);
        self.offline_pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(slot);
        self.connect_retrying
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(slot);
    }

    /// `is_authorized` with a test-only offline override. The override guard is
    /// dropped before the network await, so it never nests with the manager
    /// lock or spans a suspension point.
    async fn probe_authorized(&self, client: &Client) -> Result<bool, UiError> {
        #[cfg(test)]
        {
            let mut net = self
                .test_net
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            net.authorized_calls = net.authorized_calls.saturating_add(1);
            if net.offline {
                return Err(UiError::new("NETWORK", "offline (test override)"));
            }
            if let Some(err) = net.authorized_err.take() {
                return Err(err);
            }
            if let Some(value) = net.authorized {
                return Ok(value);
            }
        }
        with_login_timeout(client.is_authorized()).await
    }

    /// These RPC denials mean the session cannot become authorized by waiting
    /// for the transport to recover. Other errors (including NETWORK and
    /// timeouts) retain the cached identity for the existing offline path.
    fn terminal_auth_denial(err: &UiError) -> bool {
        matches!(
            err.code.as_str(),
            "AUTH_KEY_UNREGISTERED"
                | "AUTH_KEY_INVALID"
                | "SESSION_REVOKED"
                | "USER_DEACTIVATED"
                | "USER_DEACTIVATED_BAN"
        )
    }

    /// The account directories on disk, pending logins excluded.
    fn known_slots(&self) -> Vec<String> {
        account_slots(&self.data_dir)
    }

    async fn known_slots_async(&self) -> Result<Vec<String>, UiError> {
        let data_dir = self.data_dir.clone();
        tauri::async_runtime::spawn_blocking(move || account_slots(&data_dir))
            .await
            .map_err(UiError::internal)
    }

    async fn filter_visible_slots_async(
        &self,
        slots: Vec<String>,
    ) -> Result<Vec<String>, UiError> {
        let security = Arc::clone(&self.security);
        tauri::async_runtime::spawn_blocking(move || {
            if security.is_revealed() {
                return slots;
            }
            slots
                .into_iter()
                .filter(|slot| !security.is_slot_hidden_now(slot))
                .collect()
        })
        .await
        .map_err(UiError::internal)
    }

    async fn visible_slots_async(&self) -> Result<Vec<String>, UiError> {
        self.filter_visible_slots_async(self.known_slots_async().await?)
            .await
    }

    async fn slot_hidden_async(&self, slot: &str) -> Result<bool, UiError> {
        let security = Arc::clone(&self.security);
        let slot = slot.to_owned();
        tauri::async_runtime::spawn_blocking(move || security.is_slot_hidden_now(&slot))
            .await
            .map_err(UiError::internal)
    }

    /// True when a login command (back_to_phone / request_code / login_qr) must
    /// NOT reset `slot` to a fresh login form. The command can queue on the
    /// manager lock while a QR scan finishes; once it runs the slot may already
    /// hold a resolved identity, or a confirmed scan still being finished
    /// (`Qr{scanned:true}`, possibly with 2FA pending and `me=None`). Resetting
    /// either would trap the account behind the phone form until restart.
    fn slot_login_settled(inner: &Inner, slot: &str) -> bool {
        let Some(account) = inner.accounts.get(slot) else {
            return false;
        };
        if account
            .connection
            .as_ref()
            .and_then(|connection| connection.me.as_ref())
            .is_some()
        {
            return true;
        }
        matches!(&account.login, Login::Qr { scanned, .. } if scanned.load(std::sync::atomic::Ordering::Relaxed))
    }

    /// Records `slot` as the QR poller's owner and retires any OTHER slot's
    /// stale QR to Idle. The generation is global, so exporting for a new slot
    /// kills the previous poller; without this the previous account would keep
    /// showing a QR nobody watches (e.g. after cancelling an "add account").
    /// A CONFIRMED scan (scanned=true) is kept: `finish_qr_login` completes it
    /// without the poller, and dropping it would force a second scan (with 2FA
    /// pending the session is not authorized yet, so it cannot self-recover).
    fn retire_other_qr(inner: &mut Inner, slot: &str) {
        if let Some(previous_slot) = inner.qr_slot.take() {
            if previous_slot != slot {
                if let Some(account) = inner.accounts.get_mut(&previous_slot) {
                    if matches!(&account.login, Login::Qr { scanned, .. } if !scanned.load(std::sync::atomic::Ordering::Relaxed))
                    {
                        account.login = Login::Idle;
                    }
                }
            }
        }
        inner.qr_slot = Some(slot.to_owned());
    }

    /// The slot the login commands drive: a pending login when one exists,
    /// otherwise the active account, or the first-run slot "0" that the very
    /// first login writes into (and that adopting renames away).
    fn login_slot(&self, inner: &mut Inner) -> String {
        if let Some(slot) = &inner.adding {
            return slot.clone();
        }
        if inner.active.is_empty() {
            // Accounts on disk win over the scratch slot: a re-login (say
            // after a revoked session) goes to the existing account.
            self.pick_active(inner);
        }
        if !inner.active.is_empty() {
            return inner.active.clone();
        }
        // First run: a stable scratch slot that `adopt` renames once the
        // user id is known.
        "0".to_owned()
    }

    /// The account record for `slot`, created (with its sink) on first use.
    fn ensure_account<'a>(&self, inner: &'a mut Inner, slot: &str) -> &'a mut Account {
        inner
            .accounts
            .entry(slot.to_owned())
            .or_insert_with(|| {
                let name = read_account_file(&account_dir(&self.data_dir, slot))
                    .map(|account| account.name)
                    .unwrap_or_default();
                let ui = Arc::new(UiSink::with_account(slot, &name));
                ui.set_security(Arc::clone(&self.security));
                ui.set_settings(Arc::clone(&self.settings));
                // Notifications come straight from the update task, so the
                // sink needs the app handle too.
                if let Some(app) = self.app.get() {
                    ui.set_app(app.clone());
                }
                // A window that subscribed before this account existed gets
                // its events too.
                if let Some(channel) = self.window_channel.lock().clone() {
                    ui.attach(channel);
                }
                Account {
                    slot: slot.to_owned(),
                    connection: None,
                    login: Login::Idle,
                    ui,
                }
            })
    }

    /// Both chat panes and the selected forum topic belong to one account.
    /// Call with the account lock held before syncing a replacement slot.
    fn clear_notification_view(&self) {
        *self.desired_active_view.write() =
            crate::updates::ActiveView::default();
    }

    /// The first account becomes active when none is; used at startup and
    /// after a logout. The remembered choice (last shown account) wins when
    /// it still exists, so the app reopens where the user left it.
    fn pick_active(&self, inner: &mut Inner) {
        if !inner.active.is_empty()
            && !self.security.is_slot_hidden_now(&inner.active)
            && inner.accounts.contains_key(&inner.active)
        {
            // Active-never-lazy: the shown account must hold a live connection.
            inner.lazy.remove(inner.active.as_str());
            return;
        }
        let remembered = self.settings.active_slot();
        let pool = self.visible_slots();
        let (_, safe_slot) = self.security.hidden_and_safe_slots();
        inner.active = remembered
            .filter(|slot| pool.contains(slot))
            .or_else(|| safe_slot.filter(|slot| pool.contains(slot)))
            .or_else(|| pool.into_iter().min())
            .unwrap_or_default();
        self.clear_notification_view();
        // Active-never-lazy: the slot chosen here (e.g. after the active account
        // was forgotten) may have been demoted earlier. Clear the flag so the
        // current_for that follows reconnects it instead of refusing checkout.
        inner.lazy.remove(inner.active.as_str());
        self.sync_window_active(inner);
    }

    /// Marks exactly the active account's sink as the window's; the others
    /// stop serializing events the window would only discard. The cache and
    /// the backend notifications are unaffected — they run before send.
    fn sync_window_active(&self, inner: &Inner) {
        let desired = *self.desired_active_view.read();
        for (slot, account) in &inner.accounts {
            let active = slot == &inner.active;
            account.ui.set_window_active(active);
            if active {
                account.ui.set_active_view(desired);
            } else {
                // A private-chat peer id exists in every account: a stale
                // active_view on a foreign sink would suppress that account's
                // notifications while the user reads the same peer id here.
                account
                    .ui
                    .set_active_view(crate::updates::ActiveView::default());
            }
        }
    }

    /// Resolves the screen for `slot`, connecting and asking Telegram
    /// whether the stored session is still authorized when needed.
    async fn current_for(&self, inner: &mut Inner, slot: &str) -> Result<UiState, UiError> {
        if inner.keys.is_none() {
            return Ok(UiState::NeedKeys);
        }
        // A login mid-flow owns the screen for this slot.
        match &self.ensure_account(inner, slot).login {
            Login::CodeSent { phone, .. } => {
                return Ok(UiState::NeedCode { phone: phone.clone() });
            }
            Login::PasswordNeeded(token) => {
                return Ok(UiState::NeedPassword {
                    hint: token.hint().map(str::to_owned),
                });
            }
            Login::PasswordPending { hint } => {
                return Ok(UiState::NeedPassword { hint: hint.clone() });
            }
            // The QR stays on screen while the poll task watches for a scan.
            // The user picked the phone flow over the QR: an explicit arm
            // here, or the fall-through below would export a new QR and
            // loop the screen straight back.
            Login::Phone => return Ok(UiState::NeedPhone),
            Login::Qr {
                svg,
                scanned,
                expires,
            } => {
                if scanned.load(std::sync::atomic::Ordering::Relaxed) {
                    // The scan is confirmed (the import succeeded, or Telegram
                    // asked for the cloud password). Finish through the
                    // password-aware path: `finish_qr_login` asks for the 2FA
                    // password when the account has one, otherwise adopts the
                    // account like the code flow. The Qr state is KEPT until
                    // that completes — on a network hiccup the next `state`
                    // retries the same confirmed scan instead of re-exporting a
                    // fresh QR (or, with 2FA pending, bouncing to the phone
                    // form). Box::pin breaks the async recursion back through
                    // `current_for`.
                    return Box::pin(self.finish_qr_login(inner, slot)).await;
                }
                // An expired token is rejected server-side, so returning the
                // stale QR would dead-end the login: fall through to a fresh
                // export instead. Idle first, so the export below actually
                // runs. `expires == 0` (unknown) never counts as expired.
                // Compared in i64: the `now` cast must not overflow in 2038
                // (the TL field itself stays i32 by protocol).
                let now = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_secs() as i64)
                    .unwrap_or(i64::MAX);
                // The poller may have reported the token dead server-side while
                // the local clock still thinks it is valid (clock-behind skew):
                // treat that as expired too, so the QR is re-exported instead of
                // shown dead until the local expiry.
                let dead = self.qr_dead.load(std::sync::atomic::Ordering::Relaxed)
                    == self.qr_generation.load(std::sync::atomic::Ordering::Relaxed);
                if !dead && (*expires == 0 || i64::from(*expires) > now) {
                    return Ok(UiState::NeedQr {
                        token: svg.clone(),
                        expires: *expires,
                    });
                }
                // Expired by the LOCAL clock. Throttle the automatic re-export:
                // when the clock runs ahead of the server (skew) every check
                // would otherwise churn a fresh token faster than it can be
                // scanned. Keep the current QR until the interval passes; a
                // manual qr_refresh bypasses this. Clone out first so the match
                // borrow of `login` ends before `inner` is touched again.
                let svg = svg.clone();
                let expires = *expires;
                if inner
                    .qr_exported_at
                    .get(slot)
                    .is_some_and(|at| at.elapsed() < MIN_QR_EXPORT_INTERVAL)
                {
                    return Ok(UiState::NeedQr { token: svg, expires });
                }
                self.ensure_account(inner, slot).login = Login::Idle;
            }
            Login::Idle => {}
        };

        let connection = self.connect(inner, slot).await?;
        if let Some(me) = &connection.me {
            // A cached identity can bypass another server round-trip only while
            // its authorization probe is fresh. This bounds revoke detection
            // to AUTH_PROBE_TTL while avoiding a network call on each state read.
            if slot == me.id.to_string()
                && connection
                    .auth_probe_at
                    .is_some_and(|checked| checked.elapsed() < AUTH_PROBE_TTL)
            {
                return Ok(UiState::Ready { me: me.clone() });
            }
        }
        // A stored session belongs to an account that merely needs to
        // reconnect. A `Ready` answer needs the server's blessing
        // (`is_authorized`); a network error falls back to the account
        // file's data rather than bouncing the user to a login screen.
        // `Ok(false)` (a key exists but no login: a revoked session, or a
        // QR export that generated a DC key without finishing) starts a
        // login below, exactly like an empty session.
        let authorized = if connection.session.has_auth_key() {
            match self.probe_authorized(&connection.client).await {
                Ok(authorized) => authorized,
                Err(err) if Self::terminal_auth_denial(&err) => false,
                Err(_) => {
                    // F-4: a corrupt/missing account.json recovers from the
                    // session (B9) offline too, instead of bouncing a signed-in
                    // account back to the phone screen.
                    let cached_me = if let Some(me) = connection.me.clone() {
                        Some(me)
                    } else {
                        let home = account_dir(&self.data_dir, slot);
                        read_account_file_with_fallback_async(home, slot.to_owned())
                            .await
                            .map(|account| Me::from(&account))
                    };
                    connection.auth_probe_at = Some(Instant::now());
                    if let Some(me) = cached_me {
                        connection.auth_probe_at = Some(Instant::now());
                        // A-C1: a cached identity under a scratch/mismatched
                        // slot is adopted under its real id (this works offline
                        // too) rather than served Ready from the wrong slot.
                        if slot != me.id.to_string() {
                            let final_slot = me.id.to_string();
                            self.adopt(inner, slot, me).await?;
                            return Box::pin(self.current_for(inner, &final_slot)).await;
                        }
                        // Offline the cached account still serves its chats:
                        // putting `me` into the connection unlocks the update
                        // task. If the very first stream_updates fails (no
                        // network yet), the supervisor spawned by
                        // start_updates rebuilds the connection until it
                        // succeeds — the receiver is consumed by the failed
                        // attempt, so only a fresh pool/channel works.
                        connection.me = Some(me.clone());
                        self.start_updates(inner, slot);
                        return Ok(UiState::Ready { me });
                    }
                    return Ok(UiState::NeedPhone);
                }
            }
        } else {
            false
        };
        if authorized {
            connection.auth_probe_at = Some(Instant::now());
            let me = self.fetch_me(&connection.client).await?;
            // A-C1: a finished login still sitting in its scratch slot (a
            // transient fetch_me failure after sign-in left it Idle) is adopted
            // under the real user id — never Ready from the pending directory,
            // which would leave handles() serving the OLD active account under
            // the new identity (or NOT_AUTHORIZED on a first run).
            if slot != me.id.to_string() {
                let final_slot = me.id.to_string();
                self.adopt(inner, slot, me).await?;
                return Box::pin(self.current_for(inner, &final_slot)).await;
            }
            let connection = self.connect(inner, slot).await?;
            connection.me = Some(me.clone());
            // The freshly loaded `me` unlocks the update task.
            self.start_updates(inner, slot);
            write_account_file_async(
                account_dir(&self.data_dir, slot),
                AccountFile::from(&me),
            )
            .await?;
            self.request_unread_refresh(inner);
            return Ok(UiState::Ready { me });
        }
        if connection.me.is_some() {
            // `false` is a terminal authorization result, unlike an offline
            // error above. Tear down cached identity and update tasks before
            // entering a login flow; otherwise handles stay authorized locally.
            self.disconnect(inner, slot).await;
        }
        // No (usable) session: show the QR code instead of asking for a
        // phone. The token is exported once; the poll task watches for the
        // scan, and `qr_refresh` replaces the token when it expires. Offline
        // (or when Telegram refuses the token), the phone flow is the
        // fallback.
        // The handles are cloned out of `connection` before the call: it
        // holds a borrow of `inner` that the call needs back.
        let connection = self.connect(inner, slot).await?;
        let client = connection.client.clone();
        let session = Arc::clone(&connection.session);
        match self.start_qr_login(inner, slot, client, session).await {
            Ok(state) => Ok(state),
            Err(err) if err.code == "SESSION_PASSWORD_NEEDED" => {
                // The session's auth key requires the cloud password (2FA)
                // BEFORE a QR token can be exported — Telegram answers
                // exportLoginToken (or the migration import) with
                // SESSION_PASSWORD_NEEDED. Show the password screen instead of
                // falling back to the phone form (which hid the password field).
                tracing::info!("QR login requires the cloud password; showing the password screen");
                let client = self.connect(inner, slot).await?.client.clone();
                self.qr_password_step(inner, slot, &client).await
            }
            Err(err) => {
                // Keep the phone fallback for the automatic first screen, but
                // leave a trace: a silent failure looks like a dead button.
                tracing::warn!("QR export failed ({err:?}); falling back to the phone form");
                Ok(UiState::NeedPhone)
            }
        }
    }

    /// The session's auth key requires the cloud password (2FA), surfaced by
    /// `exportLoginToken`/`importLoginToken` answering `SESSION_PASSWORD_NEEDED`.
    /// Fetch the SRP parameters and show the password screen; `submit_password`
    /// (`check_password`) then completes the authorization. No `ready`/adopt here,
    /// so the caller's client clone never outlives into a Windows rename.
    async fn qr_password_step(
        &self,
        inner: &mut Inner,
        slot: &str,
        client: &Client,
    ) -> Result<UiState, UiError> {
        match self.probe_password(client).await? {
            Some(token) => {
                let hint = token.hint().map(str::to_owned);
                self.ensure_account(inner, slot).login = Login::PasswordNeeded(token);
                Ok(UiState::NeedPassword { hint })
            }
            None => {
                // 2FA is required but no usable SRP parameters came back (pending
                // reset / malformed reply): a password screen would panic on
                // submit. The next state() re-resolves (Ready if the key turns
                // out authorized, else the login retries).
                Err(UiError::new(
                    "PASSWORD_UNAVAILABLE",
                    "cloud password parameters are unavailable; try again",
                ))
            }
        }
    }

    /// Exports a fresh login token, renders it as a QR and starts the poll
    /// task that watches for the scan. Re-exporting (after an expiry or a
    /// cancel) replaces the QR: the generation bump below retires the old
    /// poller at its next wake-up, instead of leaving it to flip a flag
    /// nobody reads anymore.
    async fn start_qr_login(
        &self,
        inner: &mut Inner,
        slot: &str,
        client: Client,
        session: Arc<SqliteSession>,
    ) -> Result<UiState, UiError> {
        let (api_id, api_hash) = {
            let keys = inner.keys.as_ref().unwrap();
            (keys.api_id, keys.api_hash.clone())
        };
        // Avoid real QR requests in local tests, including implicit login after logout.
        let forced = {
            #[cfg(test)]
            {
                let mut net = self.test_net.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                net.export_err.take().or_else(|| {
                    (!net.allow_qr_network).then(|| UiError::new("NETWORK", "offline QR export (test)"))
                })
            }
            #[cfg(not(test))]
            {
                None::<UiError>
            }
        };
        let export = match forced {
            Some(err) => Err(err),
            None => {
                with_login_timeout(client.invoke(&tl::functions::auth::ExportLoginToken {
                    api_id,
                    api_hash: api_hash.clone(),
                    except_ids: Vec::new(),
                }))
                .await
            }
        };
        let mut token = match export {
            Ok(token) => token,
            // 2FA: the session's key needs the cloud password BEFORE a token can
            // be exported (Telegram answers exportLoginToken with
            // SESSION_PASSWORD_NEEDED). Stop any lingering poller, then show
            // the password screen for every caller.
            Err(err) if err.code == "SESSION_PASSWORD_NEEDED" => {
                tracing::info!("QR export requires the cloud password; showing the password screen");
                if inner.qr_slot.as_deref() == Some(slot) {
                    self.qr_generation
                        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    inner.qr_slot = None;
                    if let Some(task) = inner.qr_task.take() {
                        task.stop().await;
                    }
                    self.ensure_account(inner, slot).login = Login::Idle;
                }
                return self.qr_password_step(inner, slot, &client).await;
            }
            Err(err) => return Err(err),
        };
        // An export may itself land on another DC. Import there first and
        // point the session at it; the returned token is what the QR shows.
        // Migration is bounded so an unexpected server loop cannot hang login.
        let mut migrations = 0;
        let login = loop {
            match token {
                tl::enums::auth::LoginToken::Token(login) => break login,
                tl::enums::auth::LoginToken::MigrateTo(migrate) => {
                    if migrations >= 2 {
                        return Err(UiError::new("QR_MIGRATION_FAILED", "too many DC redirects"));
                    }
                    token = match with_login_timeout(client.invoke_in_dc(
                        migrate.dc_id,
                        &tl::functions::auth::ImportLoginToken {
                            token: migrate.token,
                        },
                    ))
                    .await
                    {
                        Ok(token) => token,
                        Err(err) if err.code == "SESSION_PASSWORD_NEEDED" => {
                            session.set_home_dc_id(migrate.dc_id).await.map_err(UiError::internal)?;
                            if inner.qr_slot.as_deref() == Some(slot) {
                                self.qr_generation
                                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                                inner.qr_slot = None;
                                if let Some(task) = inner.qr_task.take() {
                                    task.stop().await;
                                }
                                self.ensure_account(inner, slot).login = Login::Idle;
                            }
                            return self.qr_password_step(inner, slot, &client).await;
                        }
                        Err(err) => return Err(err),
                    };
                    // Raw QR login does not pass through grammers' phone
                    // helpers, which normally set the home DC for us.
                    session.set_home_dc_id(migrate.dc_id).await.map_err(UiError::internal)?;
                    migrations += 1;
                }
                // Success means the session is ALREADY authorized (e.g. a scan
                // completed during a re-export). Drop our client/session clones
                // before `ready` -> `adopt` renames the Windows directory.
                tl::enums::auth::LoginToken::Success(_) => {
                    drop(client);
                    drop(session);
                    return Box::pin(self.ready(inner, slot)).await;
                }
            }
        };
        // The QR encodes the tg:// URL, not the bare token: that is what the
        // official apps' scanner recognizes.
        let url = format!("tg://login?token={}", base64_url_encode(&login.token));
        let svg = qr_svg(&url)?;
        // `expires == 0` (unknown) must not become a never-expiring dead QR:
        // give it a local TTL so the countdown and the re-export still work.
        let expires = if login.expires == 0 {
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            (now + 30).min(i64::from(i32::MAX)) as i32
        } else {
            login.expires
        };
        // The poll task only flips a flag when the scan is confirmed; the
        // login itself is finished by `current_for` on the next window ask,
        // so the poller needs no access to the manager. The session goes
        // with it: after a DC migration the poller is the one who knows
        // which DC became home, and the session must be told before the
        // login finishes.
        let scanned = Arc::new(std::sync::atomic::AtomicBool::new(false));
        // Bump only now, after the export succeeded: a failed export keeps
        // the previous poller (and its still-scannable QR) alive.
        let generation = self.qr_generation.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
        // A previous poller (refresh) must be gone before this one starts:
        // stop awaits inner termination so its client/session drop cleanly.
        if let Some(previous) = inner.qr_task.take() {
            previous.stop().await;
        }
        // One poller lives at a time (the generation is global). If a DIFFERENT
        // slot still shows a QR, its poller was just retired — drop that stale
        // QR to Idle so its next state() re-exports a fresh, watched code
        // instead of showing a QR nobody polls (e.g. after cancelling an add).
        Self::retire_other_qr(inner, slot);
        let same_qr = matches!(
            inner.accounts.get(slot),
            Some(account) if matches!(&account.login, Login::Qr { svg: existing_svg, .. } if existing_svg == &svg)
        );
        if !(same_qr && inner.qr_exported_at.contains_key(slot)) {
            inner
                .qr_exported_at
                .insert(slot.to_owned(), std::time::Instant::now());
        }
        // A fresh token is alive: clear any dead signal from the previous one.
        // Advancing qr_generation invalidates the previous generation's dead marker.
        inner.qr_task = Some(spawn_managed("qr-poll", qr_poll_loop(
            client,
            api_id,
            api_hash,
            login.token,
            session,
            Arc::clone(&scanned),
            Arc::clone(&self.qr_generation),
            Arc::clone(&self.qr_dead),
            generation,
            self.app_handle(),
        )));
        self.ensure_account(inner, slot).login = Login::Qr {
            svg: svg.clone(),
            scanned: Arc::clone(&scanned),
            expires,
        };
        Ok(UiState::NeedQr {
            token: svg.clone(),
            expires,
        })
    }

    /// `qr_refresh`: the old token is about to expire (or the user clicked
    /// "update"); export a new one on the same connection. A confirmed scan is
    /// resolved instead (password/Ready): re-exporting would discard it.
    pub async fn qr_refresh(&self) -> Result<UiState, UiError> {
        let mut inner = self.inner.lock().await;
        let slot = self.login_slot(&mut inner);
        let scanned = match &self.ensure_account(&mut inner, &slot).login {
            Login::Qr { scanned, .. } => Some(scanned.load(std::sync::atomic::Ordering::Relaxed)),
            _ => None,
        };
        match scanned {
            None => return Err(wrong_stage()),
            Some(true) => return self.state_locked(&mut inner).await,
            Some(false) => {}
        }
        // The handles are cloned out of the connection before the call: it
        // holds a borrow of `inner` that the call needs back.
        let (client, session) = {
            let connection = self.connect(&mut inner, &slot).await?;
            (connection.client.clone(), Arc::clone(&connection.session))
        };
        self.start_qr_login(&mut inner, &slot, client, session).await
    }

    /// `check_qr`: the window asks whether the scan has completed yet — the
    /// same question `state` answers, so simply resolve the screen.
    pub async fn check_qr(&self) -> Result<UiState, UiError> {
        let mut inner = self.inner.lock().await;
        self.state_locked(&mut inner).await
    }

    /// Finishes a confirmed QR scan. Telegram requires the account's cloud
    /// password (2FA) before the session is authorized — the import answered
    /// `SESSION_PASSWORD_NEEDED` — so ask for it exactly like the phone flow
    /// (`account.getPassword` works on the registered-but-unauthorized key).
    /// Without a password the scan already authorized the session: adopt it.
    /// A failed password probe leaves `Login::Qr { scanned: true }` untouched so
    /// the next `check_qr` retries. The no-password path clears the login before
    /// `ready` (otherwise a numeric re-login slot, where `adopt` skips the
    /// rename, would re-enter this arm forever) and restores the confirmed scan
    /// if `ready` fails transiently, so it is retried rather than re-exported.
    async fn finish_qr_login(
        &self,
        inner: &mut Inner,
        slot: &str,
    ) -> Result<UiState, UiError> {
        // Probe with a SHORT-LIVED client clone: drop it before `ready` so the
        // stored connection is the only pool handle adopt has to close.
        let (password, authorized) = {
            let client = self.connect(inner, slot).await?.client.clone();
            let password = self.probe_password(&client).await?;
            // Only when there is no password step: a None probe on an
            // unauthorized session (pending reset, stripped 2FA, malformed
            // reply) must re-export, not retry `finish` forever (B1). An Err
            // here propagates and keeps Qr{scanned} for a retry, like above.
            let authorized = if password.is_none() {
                Some(self.probe_authorized(&client).await?)
            } else {
                None
            };
            (password, authorized)
        };
        match password {
            Some(token) => {
                let hint = token.hint().map(str::to_owned);
                self.ensure_account(inner, slot).login = Login::PasswordNeeded(token);
                Ok(UiState::NeedPassword { hint })
            }
            None => {
                if authorized == Some(false) {
                    // The scan did not authorize the session and there is no
                    // password to enter: drop the confirmed scan and re-resolve
                    // (a fresh, throttled QR export or the phone fallback).
                    // Retrying `finish` would loop forever under the lock with
                    // no non-destructive escape (every login command yields to
                    // the confirmed scan).
                    self.ensure_account(inner, slot).login = Login::Idle;
                    return Box::pin(self.current_for(inner, slot)).await;
                }
                // authorized == Some(true): the scan authorized the session.
                // Capture the confirmed scan, then clear it: `ready` resolves
                // back through `current_for`, and a numeric slot (re-login of a
                // revoked session) is adopted in place — `adopt` skips the
                // rename/disconnect there, so a lingering Qr{scanned} would loop
                // finish_qr_login → ready → current_for forever under the lock.
                let qr = match &self.ensure_account(inner, slot).login {
                    Login::Qr { svg, scanned, expires } => {
                        Some((svg.clone(), Arc::clone(scanned), *expires))
                    }
                    _ => None,
                };
                self.ensure_account(inner, slot).login = Login::Idle;
                match Box::pin(self.ready(inner, slot)).await {
                    Ok(state) => Ok(state),
                    Err(err) => {
                        // ready failed (e.g. a fetch_me network blip): put the
                        // confirmed scan back so the next check retries it
                        // instead of re-exporting a QR or bouncing to the phone
                        // form. Only if the slot still exists and is still Idle
                        // (a successful adopt may have renamed it away).
                        if let Some((svg, scanned, expires)) = qr {
                            if let Some(account) = inner.accounts.get_mut(slot) {
                                if matches!(account.login, Login::Idle) {
                                    account.login = Login::Qr { svg, scanned, expires };
                                }
                            }
                        }
                        Err(err)
                    }
                }
            }
        }
    }

    /// Whether the account still needs its cloud password after a QR scan.
    /// `Some(token)` carries the SRP parameters for `check_password`; `None`
    /// means the session is already authorized. `has_password` without a
    /// `current_algo` (e.g. a pending password reset) is not a login step.
    async fn probe_password(&self, client: &Client) -> Result<Option<PasswordToken>, UiError> {
        #[cfg(test)]
        {
            let mut net = self
                .test_net
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(err) = net.password_err.take() {
                return Err(err);
            }
            if let Some(raw) = net.password_raw.take() {
                return Ok(Self::password_token_from(raw));
            }
            if let Some(result) = net.password.take() {
                return Ok(result);
            }
        }
        let tl::enums::account::Password::Password(password) =
            with_login_timeout(client.invoke(&tl::functions::account::GetPassword {})).await?;
        Ok(Self::password_token_from(password))
    }

    /// Validates the SRP parameter set before handing it to `check_password`,
    /// which unwraps current_algo/srp_b/srp_id and panics on a malformed reply
    /// (`extract_password_parameters` panics on the Unknown KDF variant,
    /// `check_p_and_g` on g outside 2..=7, `pad_to_256` on over-long bytes).
    /// Accept only the concrete ModPow algo with sane parameters; a password
    /// flag without them (pending reset, stripped 2FA, future KDF, malformed
    /// reply) is not a login step. Real Telegram always sends a 256-byte safe
    /// prime p, g in 2..=7 and 256-byte srp_b/secure_random.
    fn password_token_from(password: tl::types::account::Password) -> Option<PasswordToken> {
        let algo = match &password.current_algo {
            Some(tl::enums::PasswordKdfAlgo::Sha256Sha256Pbkdf2Hmacsha512iter100000Sha256ModPow(a)) => a,
            _ => return None,
        };
        if password.has_password
            && password.srp_b.as_ref().is_some_and(|b| b.len() <= 256)
            && password.srp_id.is_some()
            && (2..=7).contains(&algo.g)
            && algo.p.len() == 256
            && password.secure_random.len() <= 256
        {
            Some(PasswordToken::new(password))
        } else {
            None
        }
    }

    async fn fetch_me(&self, client: &Client) -> Result<Me, UiError> {
        #[cfg(test)]
        {
            let mut net = self
                .test_net
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(err) = net.me_err.take() {
                return Err(err);
            }
            if let Some(me) = &net.me {
                return Ok(me.clone());
            }
        }
        let user = with_login_timeout(client.get_me()).await?;
        Ok(Me {
            id: user.id().bare_id().unwrap_or_default(),
            name: user.full_name(),
            username: user.username().map(str::to_owned),
            phone: user.phone().map(str::to_owned),
            photo_id: user.photo().map(|photo| photo.photo_id.to_string()),
        })
    }

    /// The `Ready` path of a login: adopt the account's directory under its
    /// real user id, then hand the screen over.
    async fn ready(&self, inner: &mut Inner, slot: &str) -> Result<UiState, UiError> {
        let me = {
            let connection = self.connect(inner, slot).await?;
            self.fetch_me(&connection.client).await?
        };
        let final_slot = me.id.to_string();
        let me = self.adopt(inner, slot, me).await?;
        // adopt dropped the old connection (the Windows rename needs the DB
        // closed) and already wrote the account file, resolved active/lazy and
        // refreshed unread. The session is authorized — sign_in/check_password
        // and fetch_me just succeeded on this very key — and `me` is in hand, so
        // reconnect and hand the identity over directly. This is the authorized
        // tail of `current_for` minus its redundant is_authorized + get_me
        // round-trips, each of which costs a bad-salt retry on the fresh pool.
        let connection = self.connect(inner, &final_slot).await?;
        connection.me = Some(me.clone());
        connection.auth_probe_at = Some(Instant::now());
        self.start_updates(inner, &final_slot);
        Ok(UiState::Ready { me })
    }

    /// A finished login: the account's directory moves from its scratch
    /// slot (`pending-<n>` or the first-run "0") to the real user id, and
    /// the connection is rebuilt from the new path. The reconnect is lazy —
    /// the next `connect` opens it — so this part runs offline too.
    async fn adopt(&self, inner: &mut Inner, slot: &str, me: Me) -> Result<Me, UiError> {
        let final_slot = me.id.to_string();
        let expected_slot_gen = self.lifecycle_gen(slot);
        let expected_final_gen = self.lifecycle_gen(&final_slot);
        let from = account_dir(&self.data_dir, slot);
        let to = account_dir(&self.data_dir, &final_slot);
        // A finished "add another account" ends with the window looking at
        // the new account (the drawer switches back); every other adopt is
        // the first run or a re-login, where the adopted account is the
        // only one anyway.
        let was_adding = inner.adding.as_deref() == Some(slot);
        let previous_active = inner.active.clone();
        // A thumbnail/media commit holds the per-slot DB gate across its
        // generation check and blocking file publication. Take both gates in
        // deterministic order before bumping either generation so an old
        // request cannot publish into the scratch or final account tree after
        // adoption. In-place re-login still needs the final slot gate.
        let mut guarded_slots = vec![slot.to_owned(), final_slot.clone()];
        guarded_slots.sort_unstable();
        guarded_slots.dedup();
        let mut _slot_db_guards = Vec::with_capacity(guarded_slots.len());
        for guarded_slot in &guarded_slots {
            _slot_db_guards.push(self.lock_slot_db(guarded_slot).await);
        }
        if self.lifecycle_gen(slot) != expected_slot_gen
            || self.lifecycle_gen(&final_slot) != expected_final_gen
        {
            return Err(UiError::new("ACCOUNT_GONE", "the account lifecycle changed"));
        }
        if slot != final_slot {
            // A-C3/A-M1: the scratch slot goes away and the final slot's old
            // connection (a re-login) is replaced; retire captured Handles for
            // both so late tasks cannot write into the moved/erased trees.
            self.bump_lifecycle(slot);
            self.bump_lifecycle(&final_slot);
            // Also drop a live QR poller ONLY if it belongs to this slot:
            // bump generation and stop+await so the files inside the scratch
            // tree are closed before the rename below without killing another
            // slot's active QR poller.
            if inner.qr_slot.as_deref() == Some(slot) {
                self.qr_generation
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                if let Some(task) = inner.qr_task.take() {
                    task.stop().await;
                }
                inner.qr_slot = None;
            }
            // The scratch slot is renamed away: drop its QR bookkeeping.
            inner.qr_exported_at.remove(slot);
            // Windows refuses to rename a directory whose database is open:
            // stop the pool task first and drop the Db, then rename.
            self.disconnect(inner, slot).await;
            tokio::fs::create_dir_all(to.parent().expect("accounts parent")).await?;
            if tokio::fs::try_exists(&from).await? {
                if tokio::fs::try_exists(&to).await? {
                    // Re-login of an account whose tree already exists (an
                    // expired session): PRESERVE its cached history, anti-delete
                    // / TTL media, pins and receipts — refresh only the
                    // authorization from the fresh scratch session. Deleting
                    // the old tree here would lose all of that irrecoverably.
                    self.disconnect(inner, &final_slot).await;
                    let scratch = from.clone();
                    let existing = to.clone();
                    tauri::async_runtime::spawn_blocking(move || merge_session(&scratch, &existing))
                        .await
                        .map_err(UiError::internal)??;
                    // A-C1: drop the existing record only AFTER the merge
                    // succeeded. Removing it first left both connections dead
                    // AND the record gone when merge_session errored; now a
                    // merge failure keeps the old account recoverable.
                    inner.accounts.remove(&final_slot);
                    let _ = tokio::fs::remove_dir_all(&from).await;
                } else {
                    move_account_dir(&from, &to).await?;
                }
            } else {
                tokio::fs::create_dir_all(&to).await?;
            }
            // The media cache follows the database. An existing tree keeps its
            // media (the fresh scratch has none yet); never delete it.
            let media_from = media_dir(&self.cache_dir, slot);
            let media_to = media_dir(&self.cache_dir, &final_slot);
            if tokio::fs::metadata(&media_from).await.is_ok_and(|meta| meta.is_dir())
                && !tokio::fs::try_exists(&media_to).await.unwrap_or(true)
            {
                let _ = tokio::fs::rename(&media_from, &media_to).await;
            }
            // The scratch record continues under its final name, with a sink
            // tagged (and titled) for the account it now is.
            if let Some(mut account) = inner.accounts.remove(slot) {
                account.slot = final_slot.clone();
                let ui = Arc::new(UiSink::with_account(&final_slot, &me.name));
                ui.set_security(Arc::clone(&self.security));
                ui.set_settings(Arc::clone(&self.settings));
                if let Some(app) = self.app.get() {
                    ui.set_app(app.clone());
                }
                if let Some(channel) = self.window_channel.lock().clone() {
                    ui.attach(channel);
                }
                account.ui = ui;
                inner.accounts.insert(final_slot.clone(), account);
            }
            if inner.adding.as_deref() == Some(slot) {
                inner.adding = None;
            }
        } else {
            // Re-login in place (numeric slot): still advance its lifecycle
            // generation so any concurrent revoke/logout from the prior
            // incarnation cannot erase the newly adopted account.
            self.bump_lifecycle(&final_slot);
        }
        write_account_file_async(to.clone(), AccountFile::from(&me)).await?;
        if inner.qr_slot.as_deref() == Some(final_slot.as_str()) {
            self.qr_generation
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            inner.qr_slot = None;
            if let Some(task) = inner.qr_task.take() {
                task.stop().await;
            }
        }
        self.ensure_account(inner, &final_slot).login = Login::Idle;
        // Lazy hygiene: the scratch slot is gone and the final slot's old
        // (possibly demoted) record was replaced. Neither may stay marked lazy,
        // or the adopted account — now active — would refuse checkout.
        inner.lazy.remove(slot);
        inner.lazy.remove(final_slot.as_str());
        inner.lazy_unread_cache.remove(slot);
        inner.lazy_unread_cache.remove(final_slot.as_str());
        if was_adding
            || inner.active.is_empty()
            || !inner.accounts.contains_key(&inner.active)
        {
            inner.active = final_slot.clone();
        }
        if inner.active != previous_active {
            self.clear_notification_view();
        }
        // E1 invariant: after adding an account, only the NEW active stays
        // live. The previous active must be demoted just like on a manual
        // switch, or its pool/update task keeps running and the RAM saving is
        // lost until the next switch/restart (B5).
        if was_adding && !previous_active.is_empty() && previous_active != final_slot {
            self.demote_to_lazy(inner, &previous_active).await;
            inner.lazy_unread_cache.remove(previous_active.as_str());
        }
        self.sync_window_active(inner);
        // Remember the adopted account as the one to reopen into (a fresh
        // login becomes active; without persisting it a restart would return
        // to the previous account).
        let settings = Arc::clone(&self.settings);
        let active_slot = inner.active.clone();
        if let Err(err) = tauri::async_runtime::spawn_blocking(move || {
            settings.set_active_slot(&active_slot)
        })
        .await
        .map_err(UiError::internal)
        {
            tracing::warn!("could not persist adopted active account: {}", err.message);
        }
        match self.visible_slots_async().await {
            Ok(slots) => updates::set_account_count(slots.len()),
            Err(err) => tracing::warn!("could not refresh visible account count: {}", err.message),
        }
        self.request_unread_refresh(inner);
        Ok(me)
    }

    /// Test seam for `adopt`: the network part (get_me) is the caller's
    /// business, the rename is not. `adopt_pending` performs stop → rename →
    /// reconnect bookkeeping with the id handed to it.
    // Test seam: production adopts through `adopt` inside `current_for`.
    #[cfg(test)]
    pub async fn adopt_pending(
        &self,
        me_id: i64,
        name: &str,
        username: Option<&str>,
        phone: Option<&str>,
        photo_id: Option<&str>,
    ) -> Result<UiState, UiError> {
        let mut inner = self.inner.lock().await;
        let slot = inner
            .adding
            .clone()
            .ok_or_else(|| UiError::new("WRONG_STAGE", "no login in progress"))?;
        let me = Me {
            id: me_id,
            name: name.to_owned(),
            username: username.map(str::to_owned),
            phone: phone.map(str::to_owned),
            photo_id: photo_id.map(str::to_owned),
        };
        let me = self.adopt(&mut inner, &slot, me).await?;
        Ok(UiState::Ready { me })
    }

    /// Starts (or restarts) the update task of a connected, authorized
    /// account.
    fn start_updates(&self, inner: &mut Inner, slot: &str) {
        // E1: a live update task is the definition of "not lazy". Clear the flag
        // up front (before the mutable account borrow below) so every promotion
        // path — switch, startup, supervisor rebuild — retires it.
        inner.lazy.remove(slot);
        inner.lazy_unread_cache.remove(slot);
        let Some(account) = inner.accounts.get_mut(slot) else {
            return;
        };
        let Some(connection) = &mut account.connection else {
            return;
        };
        if connection.update_task.is_some() || connection.me.is_none() {
            return;
        }
        let Some(receiver) = connection.updates.take() else {
            return;
        };
        // The update task tells the manager when the unread total may have
        // moved; reaching back through the app keeps `run` free of the
        // manager's type. Runs on the async runtime: no lock is held here.
        let on_unread: Box<dyn Fn() + Send> = match self.app.get() {
            Some(app) => {
                let app = app.clone();
                Box::new(move || {
                    use tauri::Manager;
                    if let Some(tg) = app.try_state::<Telegram>() {
                        tg.request_background_unread(false);
                    }
                })
            }
            None => Box::new(noop),
        };
        // The run task signals its end through a watch channel; an
        // untracked supervisor then rebuilds the connection if the task
        // died on its FIRST stream_updates (an offline start): that failure
        // consumes the receiver, so a fresh pool/channel is the only way
        // back. Untracked on purpose — disconnect aborts `update_task`,
        // and the supervisor must survive intentional teardowns to notice
        // the account is gone (adopt renames it, logout removes it).
        let (done_tx, mut done_rx) = tokio::sync::watch::channel(false);
        let update_alive = Arc::clone(&connection.update_alive);
        let connection_generation = connection.generation;
        let lifecycle_generation = self.lifecycle_gen(slot);
        let slot_generation_guard = self.slot_generation_guard(slot, lifecycle_generation);
        let message_cache = self.message_cache.clone();
        update_alive.store(true, std::sync::atomic::Ordering::Relaxed);
        let run_args = (
            connection.client.clone(),
            receiver,
            Arc::clone(&connection.db),
            Arc::clone(&connection.session),
            connection.me.as_ref().expect("me is checked above").id,
            Arc::clone(&account.ui),
            Arc::clone(&self.settings),
            media_dir(&self.cache_dir, slot),
            Arc::clone(&self.file_downloads),
            Arc::clone(&connection.online),
        );
        connection.update_task = Some(spawn_managed("update-run", async move {
            let (client, receiver, db, session, self_id, ui, settings, cache_dir, downloads, online) = run_args;
            // Signal on ANY exit, panic included: a dropped sender would make
            // the supervisor stand down and leave update_alive stuck true,
            // silently killing the account's updates forever. spawn_managed
            // reports non-cancel panics; the guard feeds the watch channel.
            struct EndSignal {
                alive: Arc<std::sync::atomic::AtomicBool>,
                tx: tokio::sync::watch::Sender<bool>,
            }
            impl Drop for EndSignal {
                fn drop(&mut self) {
                    self.alive.store(false, std::sync::atomic::Ordering::Relaxed);
                    let _ = self.tx.send(true);
                }
            }
            let _end = EndSignal { alive: update_alive, tx: done_tx };
            updates::run(
                client,
                receiver,
                db,
                session,
                self_id,
                ui,
                settings,
                cache_dir,
                downloads,
                online,
                lifecycle_generation,
                slot_generation_guard,
                message_cache,
                on_unread,
            )
            .await;
        }));
        if let Some(app) = self.app.get().cloned() {
            let slot_owned = slot.to_owned();
            spawn_logged("update-supervisor", async move {
                // Wait for the run task to end (send(true) or drop on abort).
                while !*done_rx.borrow_and_update() {
                    if done_rx.changed().await.is_err() {
                        return;
                    }
                }
                // Rebuild with backoff until a fresh task takes over (its
                // supervisor continues the chain), the account goes away,
                // or a login flow starts (revoked session → QR/phone: the
                // user must act, retrying would only churn the QR export).
                let mut delay = Duration::from_secs(5);
                loop {
                    tokio::time::sleep(delay).await;
                    use tauri::Manager;
                    let Some(tg) = app.try_state::<Telegram>() else { return };
                    let mut inner = tg.inner.lock().await;
                    // Gone (logout) or renamed (adopt): nothing to revive.
                    if !inner.accounts.contains_key(&slot_owned) {
                        return;
                    }
                    // A2: a logout/revoke owns this slot's connection right
                    // now; rebuilding it would kill the sign_out round-trip.
                    if tg.is_logging_out(&slot_owned) {
                        return;
                    }
                    // E1: demoted to lazy on an account switch — stay offline;
                    // its unread is swept from SQLite instead. Do not rebuild.
                    if inner.lazy.contains(&slot_owned) {
                        return;
                    }
                    // Someone already rebuilt a live task: stand down.
                    let alive = inner
                        .accounts
                        .get(&slot_owned)
                        .and_then(|account| account.connection.as_ref())
                        .is_some_and(|connection| {
                            connection.update_alive.load(std::sync::atomic::Ordering::Relaxed)
                        });
                    if alive {
                        return;
                    }
                    // A-M1: a replacement connection (re-add of the same id
                    // after a logout, or a proxy/supervisor rebuild) carries a
                    // new sequence and its own supervisor. This stale one must
                    // not disconnect the replacement while it prepares. A None
                    // connection (our own teardown mid-retry) is not a
                    // replacement, so the backoff retry below still runs.
                    let replaced = inner
                        .accounts
                        .get(&slot_owned)
                        .and_then(|account| account.connection.as_ref())
                        .is_some_and(|connection| connection.generation != connection_generation);
                    if replaced {
                        return;
                    }
                    tg.disconnect(&mut inner, &slot_owned).await;
                    drop(inner);
                    // The network round-trips run OUTSIDE the manager lock
                    // (connect_slot), so a dead proxy cannot freeze every
                    // account's UI for N timeouts.
                    let transport_ok = tg.connect_slot(&slot_owned).await;
                    let inner = tg.inner.lock().await;
                    let account = inner.accounts.get(&slot_owned);
                    let revived = account
                        .and_then(|a| a.connection.as_ref())
                        .is_some_and(|c| c.update_alive.load(std::sync::atomic::Ordering::Relaxed));
                    let in_login = account.is_some_and(|a| !matches!(a.login, Login::Idle));
                    let connected = account.is_some_and(|a| a.connection.is_some());
                    drop(inner);
                    if !transport_ok && !in_login {
                        if tg.try_auto_rotate_proxy().await || revived {
                            return;
                        }
                        delay = (delay * 2).min(Duration::from_secs(30));
                        continue;
                    }
                    if revived || in_login {
                        return;
                    }
                    if connected {
                        // A connection without a run task: revoked session
                        // (the window's state() shows the login) or offline
                        // with no cached identity. Retrying would only churn.
                        return;
                    }
                    if tg.try_auto_rotate_proxy().await {
                        return;
                    }
                    // Hard failure (connect error): back off and retry.
                    delay = (delay * 2).min(Duration::from_secs(30));
                }
            });
        }
    }

    /// Returns the live connection of `slot`, creating it on first use.
    /// Sockets are opened lazily by the pool, so this does not touch the
    /// network.
    async fn connect<'a>(
        &self,
        inner: &'a mut Inner,
        slot: &str,
    ) -> Result<&'a mut Connection, UiError> {
        if !self.settings.network_allowed() {
            return Err(UiError::new(
                "SETTINGS_INVALID",
                "settings.json is corrupt or unreadable; repair it before connecting",
            ));
        }
        let api_id = inner
            .keys
            .as_ref()
            .ok_or_else(|| UiError::new("KEYS_MISSING", "API keys are not set"))?
            .api_id;

        inner.lazy_unread_cache.remove(slot);
        let account = self.ensure_account(inner, slot);
        if account.connection.is_none() {
            let home = account_dir(&self.data_dir, slot);
            tokio::fs::create_dir_all(&home).await?;
            let db_path = home.join(DB_FILE);
            let (db, session) = tokio::task::spawn_blocking(move || {
                let db = store::open(db_path).map_err(UiError::internal)?;
                let session = SqliteSession::load(Arc::clone(&db)).map_err(UiError::internal)?;
                Ok::<_, UiError>((db, Arc::new(session)))
            })
                .await
                .map_err(UiError::internal)??;
            let app_settings = self.settings.snapshot();
            let conn_spec = self.net.prepare_connection_sync(&app_settings)?;
            let proxy_url = conn_spec.proxy_url.clone();
            let defaults = ConnectionParams::default();
            let custom_or = |custom: &str, fallback: String| -> String {
                let sanitized = crate::settings::sanitize_fingerprint(custom);
                if sanitized.is_empty() {
                    fallback
                } else {
                    sanitized
                }
            };
            let transport: Box<dyn Fn() -> Box<dyn grammers_mtproto::transport::Transport + Send> + Send + Sync> =
                if conn_spec.padded_intermediate {
                    Box::new(|| {
                        Box::new(grammers_mtproto::transport::Obfuscated::new(
                            crate::net::mtproto_proxy::PaddedIntermediate::new(),
                        ))
                    })
                } else if conn_spec.obfuscated_transport {
                    Box::new(|| {
                        Box::new(grammers_mtproto::transport::Obfuscated::new(
                            grammers_mtproto::transport::Intermediate::new(),
                        ))
                    })
                } else {
                    defaults.transport
                };
            let device_model = custom_or(&app_settings.device_model, defaults.device_model);
            let system_version = custom_or(&app_settings.system_version, defaults.system_version);
            let app_version = custom_or(
                &app_settings.app_version,
                env!("CARGO_PKG_VERSION").to_owned(),
            );
            let params = ConnectionParams {
                device_model: device_model.clone(),
                system_version: system_version.clone(),
                app_version: app_version.clone(),
                // The default policy sleeps through flood waits of up to a
                // minute, which would look like a frozen button. Wait only for
                // short ones and report the rest to the user.
                retry_policy: Box::new(AutoSleep {
                    tries: NonZeroU32::new(2).unwrap_or(NonZeroU32::MIN),
                    threshold: Duration::from_secs(3),
                    io_errors_as_flood_of: Some(Duration::from_secs(1)),
                }),
                proxy_url: proxy_url.clone(),
                use_ipv6: conn_spec.use_ipv6,
                transport,
                // Reuse the server salt proven by a previous connection with
                // this account's auth_key, skipping the bad-salt round trip on
                // reconnect. The session persists it after each successful
                // exchange; a stale value self-heals in one cycle.
                salt_store: Some(Arc::clone(&session) as Arc<dyn SaltStore>),
                ..defaults
            };
            let SenderPool {
                runner,
                handle,
                updates,
            } = SenderPool::with_configuration(Arc::clone(&session), api_id, params);

            let (media_client, media_pool_task) =
                if let Some(ref media_proxy_url) = conn_spec.media_proxy_url {
                    let media_defaults = ConnectionParams::default();
                    let media_transport: Box<
                        dyn Fn() -> Box<dyn grammers_mtproto::transport::Transport + Send> + Send + Sync,
                    > = if conn_spec.media_padded_intermediate {
                        Box::new(|| {
                            Box::new(grammers_mtproto::transport::Obfuscated::new(
                                crate::net::mtproto_proxy::PaddedIntermediate::new(),
                            ))
                        })
                    } else if conn_spec.media_obfuscated_transport {
                        Box::new(|| {
                            Box::new(grammers_mtproto::transport::Obfuscated::new(
                                grammers_mtproto::transport::Intermediate::new(),
                            ))
                        })
                    } else {
                        media_defaults.transport
                    };
                    let media_params = ConnectionParams {
                        device_model,
                        system_version,
                        app_version,
                        retry_policy: Box::new(AutoSleep {
                            tries: NonZeroU32::new(2).unwrap_or(NonZeroU32::MIN),
                            threshold: Duration::from_secs(3),
                            io_errors_as_flood_of: Some(Duration::from_secs(1)),
                        }),
                        proxy_url: Some(media_proxy_url.clone()),
                        use_ipv6: conn_spec.use_ipv6,
                        transport: media_transport,
                        salt_store: Some(Arc::clone(&session) as Arc<dyn SaltStore>),
                        ..media_defaults
                    };
                    let SenderPool {
                        runner: media_runner,
                        handle: media_handle,
                        updates: media_updates,
                    } = SenderPool::with_configuration(Arc::clone(&session), api_id, media_params);
                    drop(media_updates);
                    (
                        Some(Client::new(media_handle)),
                        Some(async_runtime::spawn(media_runner.run())),
                    )
                } else {
                    (None, None)
                };

            account.connection = Some(Connection {
                client: Client::new(handle),
                media_client,
                media_pool_task,
                session,
                db,
                pool_task: async_runtime::spawn(runner.run()),
                updates: Some(updates),
                update_task: None,
                me: None,
                online: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                // False until start_updates spawns the run task: a prepared
                // connection that never got there must not look alive to the
                // supervisor's stand-down check.
                update_alive: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                auth_probe_at: None,
                generation: self.next_connection_seq(),
                proxy_url,
                route_sig: conn_spec.route_sig,
            });
        }
        Ok(account
            .connection
            .as_mut()
            .expect("connection was just created"))
    }

    /// Stops `slot`'s network tasks and drops its open database.
    async fn disconnect(&self, inner: &mut Inner, slot: &str) {
        // A dropped connection must not leave a dialog iterator behind: the
        // next load for this slot has to start a new generation. Removing the
        // Arc is immediate even while that slot's page is still in flight.
        self.dialog_cursor
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(slot);
        let Some(account) = inner.accounts.get_mut(slot) else {
            return;
        };
        account.login = Login::Idle;
        let Some(mut connection) = account.connection.take() else {
            return;
        };
        if let Some(task) = connection.update_task.take() {
            task.stop().await;
        }
        connection.client.disconnect();
        if let Some(ref media_client) = connection.media_client {
            media_client.disconnect();
        }
        let Connection {
            client,
            media_client,
            media_pool_task,
            session,
            db,
            pool_task,
            updates,
            ..
        } = connection;
        pool_task.abort();
        if let Some(ref task) = media_pool_task {
            task.abort();
        }
        // Wait until the runner has really stopped using the session, then
        // drop every handle cleanly: closing the SQLite files is what lets
        // Windows rename (or delete) the directory afterwards.
        let _ = pool_task.await;
        if let Some(task) = media_pool_task {
            let _ = task.await;
        }
        drop(media_client);
        drop(client);
        drop(updates);
        drop(session);
        // Transient readers (e.g. `recompute_unread`, `shrink_live_caches`)
        // may still hold a cloned `Db` briefly on the blocking pool.
        for _ in 0..50 {
            if Arc::strong_count(&db) <= 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let leftover = Arc::strong_count(&db);
        if leftover > 1 {
            tracing::warn!("disconnect({slot}): db still has {leftover} active references");
        }
        drop(db);
    }

    /// E1: demote a ready account to lazy — stop its network tasks and drop the
    /// open handles, but keep its record, sink and on-disk data so the unread
    /// sweep still counts it and a later switch reconnects it. A login in
    /// progress (or an identity-less connection) is never demoted: that falls
    /// back to the current behavior rather than orphaning the login step.
    async fn demote_to_lazy(&self, inner: &mut Inner, slot: &str) {
        // A2: never tear down a connection whose logout/revoke is in flight.
        if self.is_logging_out(slot) {
            return;
        }
        // Opt-in: with `lazyAccounts` off the previous active stays fully live
        // after a switch (pre-E1 behavior), so every account keeps ringing.
        if !self.lazy_accounts_on() {
            return;
        }
        let ready = inner.accounts.get(slot).is_some_and(|account| {
            matches!(account.login, Login::Idle)
                && account
                    .connection
                    .as_ref()
                    .is_some_and(|connection| connection.me.is_some())
        });
        if !ready {
            return;
        }
        // Mark BEFORE the teardown: the update task's supervisor wakes on the
        // abort and reads this flag under the same manager lock, so it stands
        // down instead of rebuilding the connection we just dropped.
        inner.lazy.insert(slot.to_owned());
        inner.lazy_unread_cache.remove(slot);
        self.disconnect(inner, slot).await;
    }

    /// Drops `slot`'s connection and erases everything tied to the account.
    async fn forget_account(&self, inner: &mut Inner, slot: &str) -> Result<(), UiError> {
        validate_slot(slot)?;
        let _slot_db = self.lock_slot_db(slot).await;
        // Retire the QR poller ONLY when it belongs to this slot: forgetting a
        // background account while another slot displays a QR must not kill the
        // live QR poller.
        if inner.qr_slot.as_deref() == Some(slot) {
            self.qr_generation
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            if let Some(task) = inner.qr_task.take() {
                task.stop().await;
            }
            inner.qr_slot = None;
        }
        // Drop the slot's QR bookkeeping so the maps do not accumulate keys for
        // accounts that no longer exist.
        inner.qr_exported_at.remove(slot);
        // A-C3: quiesce BEFORE erasing. Bumping the lifecycle generation makes
        // every in-flight Handle (downloads, detached media copies, picture
        // batches, album uploads) fail its `slot_is_current` re-check, and
        // purging the per-slot queues drops their pending work, so a late task
        // cannot recreate the tree we are about to erase.
        self.bump_lifecycle(slot);
        self.purge_slot_queues(slot);
        self.disconnect(inner, slot).await;
        // Cached pictures belong to the account too. Each erase is guarded:
        // a direct child of its root only, never a symlink/junction target.
        // Aggregate the errors instead of stopping at the first: on Windows an
        // open cloned Db makes remove_dir_all fail, and returning Err AFTER
        // removing the record used to leave a zombie (the surviving directory
        // is relisted by known_slots). Keep the record on failure so the logout
        // is retryable once the handle closes.
        let account_path = account_dir(&self.data_dir, slot);
        let accounts_root = self.data_dir.join(ACCOUNTS_DIR);
        let media_path = media_dir(&self.cache_dir, slot);
        let media_root = self.cache_dir.clone();
        // Recursive removal can scan thousands of media files and retries
        // briefly while Windows releases SQLite/WAL handles. Keep that work
        // off Tokio's async worker; the slot DB guard and manager lock remain
        // held so another account operation cannot recreate this slot midway.
        let errors = tauri::async_runtime::spawn_blocking(move || {
            let mut errors = Vec::new();
            for (dir, root) in [
                (account_path, accounts_root),
                (media_path, media_root),
            ] {
                if let Err(err) = erase_account_dir(&dir, &root) {
                    errors.push(format!("{}: {}", dir.display(), err.message));
                }
            }
            errors
        })
        .await
        .map_err(UiError::internal)?;
        if !errors.is_empty() {
            return Err(UiError::new("ERASE_FAILED", errors.join("; ")));
        }
        inner.accounts.remove(slot);
        // Lazy hygiene: a forgotten slot must not linger in the lazy set (it
        // would block a future re-add of the same id from checking out).
        inner.lazy.remove(slot);
        inner.lazy_unread_cache.remove(slot);
        if inner.active == slot {
            inner.active.clear();
        }
        if inner.adding.as_deref() == Some(slot) {
            inner.adding = None;
        }
        match self.visible_slots_async().await {
            Ok(slots) => updates::set_account_count(slots.len()),
            Err(err) => tracing::warn!("could not refresh visible account count: {}", err.message),
        }
        self.pick_active(inner);
        self.request_unread_refresh(inner);
        Ok(())
    }

    /// `save_keys`/`clear_keys`: the auth keys are bound to the api_id, so
    /// every session on disk is wiped (accounts and pending alike).
    async fn forget_all_accounts(&self, inner: &mut Inner) -> Result<(), UiError> {
        let known_slots = self.known_slots_async().await?;
        let mut slots: Vec<String> = inner
            .accounts
            .keys()
            .cloned()
            .chain(known_slots)
            .chain(inner.adding.clone())
            .collect();
        // The three sources overlap (a live account is also on disk); dedup so
        // each slot is forgotten once, not once per source.
        slots.sort();
        slots.dedup();
        let expected_gens: Vec<(String, u64)> = slots
            .into_iter()
            .map(|slot| {
                let gen_seq = self.lifecycle_gen(&slot);
                (slot, gen_seq)
            })
            .collect();
        // A-M9: aggregate cleanup errors instead of stopping at the first — a
        // single locked directory must not leave the rest of the accounts
        // half-erased with the key rotation already committed.
        let mut errors: Vec<String> = Vec::new();
        for (slot, expected_gen) in &expected_gens {
            if self.lifecycle_gen(slot) != *expected_gen {
                continue;
            }
            if let Err(err) = self.forget_account(inner, slot).await {
                errors.push(err.message);
            }
        }
        if errors.is_empty() {
            inner.accounts.clear();
            inner.lazy.clear();
            inner.lazy_unread_cache.clear();
            inner.active.clear();
            self.clear_notification_view();
            inner.adding = None;
            updates::set_account_count(0);
            Ok(())
        } else {
            // Failed slots keep their records (forget_account left them
            // retryable); only retire bookkeeping that no longer points at a
            // live account.
            inner.adding = None;
            // Keep lazy flags only for records that survived the failed erase.
            inner.lazy.retain(|slot| inner.accounts.contains_key(slot));
            inner
                .lazy_unread_cache
                .retain(|slot, _| inner.accounts.contains_key(slot));
            if !inner.accounts.contains_key(&inner.active) {
                inner.active.clear();
                self.clear_notification_view();
            }
            match self.visible_slots_async().await {
                Ok(slots) => updates::set_account_count(slots.len()),
                Err(err) => tracing::warn!("could not refresh visible account count: {}", err.message),
            }
            Err(UiError::new("ERASE_FAILED", errors.join("; ")))
        }
    }

    /// Local teardown of `slot` (account or pending): disconnect, quiesce and
    /// erase. A-M2: the remote revocation runs separately (`revoke_remote`)
    /// OUTSIDE the manager lock and best-effort, so a revoked key (401) or an
    /// offline machine can never trap the account in the list — local erase is
    /// unconditional once the user confirmed.
    async fn logout_locked(
        &self,
        inner: &mut Inner,
        slot: &str,
        clear_hidden_on_erase: bool,
    ) -> Result<(), UiError> {
        self.forget_account(inner, slot).await?;
        let settings = Arc::clone(&self.settings);
        let slot_owned = slot.to_owned();
        tauri::async_runtime::spawn_blocking(move || {
            settings.forget_account_settings(&slot_owned)
        })
        .await
        .map_err(UiError::internal)??;
        if let Some(app) = self.app.get().cloned() {
            let slot_owned = slot.to_owned();
            tauri::async_runtime::spawn_blocking(move || {
                use tauri::Manager;
                if let Some(vault) = app.try_state::<crate::vault::SecretVault>() {
                    if let Err(err) = vault.wipe_slot(&slot_owned) {
                        tracing::error!(
                            slot = %slot_owned,
                            "failed wiping SecretVault entries for slot: {}",
                            err.message
                        );
                        return Err(err);
                    }
                }
                Ok::<_, UiError>(())
            })
            .await
            .map_err(UiError::internal)??;
        }
        if clear_hidden_on_erase {
            let security = Arc::clone(&self.security);
            let slot_owned = slot.to_owned();
            tauri::async_runtime::spawn_blocking(move || {
                security.remove_wiped_hidden_slots(&[slot_owned])
            })
            .await
            .map_err(UiError::internal)??;
        }
        Ok(())
    }

    /// Best-effort remote sign-out, bounded and run OUTSIDE the manager lock so
    /// a dead network cannot freeze every account behind the global mutex.
    /// Captures the lifecycle generation alongside the client so the caller can
    /// detect a slot recycled during the RPC. A live connection revokes through
    /// itself; a lazy/offline account (no connection) gets a TEMPORARY one built
    /// from its on-disk auth key (B3). `None`: nothing to revoke through (no auth
    /// key, or the connection could not be opened) — local erase still proceeds.
    /// The outcome is reported through tracing; it never blocks the logout.
    async fn revoke_remote(&self, slot: &str, expected_gen: u64) -> Option<u64> {
        let live = {
            let inner = self.inner.lock().await;
            if self.lifecycle_gen(slot) != expected_gen {
                return None;
            }
            inner
                .accounts
                .get(slot)
                .and_then(|account| account.connection.as_ref())
                .map(|connection| connection.client.clone())
        };
        if let Some(client) = live {
            self.sign_out_bounded(slot, &client).await;
            return Some(expected_gen);
        }
        self.revoke_without_connection(slot, expected_gen).await
    }

    /// B3: a lazy/offline account holds no live connection, so the fast path
    /// cannot revoke its server session. Build a TEMPORARY connection from the
    /// on-disk auth key, sign out through it (bounded), then tear it down so the
    /// erase can close the files and no half-connection is left for a supervisor
    /// to revive. Best-effort: any failure is logged and the caller still erases
    /// locally. Returns the lifecycle generation captured before the round-trip
    /// (recycle detection), or `None` when there was nothing to revoke through.
    async fn revoke_without_connection(&self, slot: &str, expected_gen: u64) -> Option<u64> {
        if !self.slot_has_auth_key_async(slot).await {
            return Some(expected_gen);
        }
        let known_slots = match self.known_slots_async().await {
            Ok(slots) => slots,
            Err(err) => {
                tracing::warn!("logout: could not enumerate accounts before revocation: {}", err.message);
                return Some(expected_gen);
            }
        };
        let prepared = {
            let mut inner = self.inner.lock().await;
            if self.lifecycle_gen(slot) != expected_gen
                || (!inner.accounts.contains_key(slot)
                    && !known_slots.iter().any(|known| known == slot))
            {
                return Some(expected_gen);
            }
            let temporary = inner
                .accounts
                .get(slot)
                .and_then(|account| account.connection.as_ref())
                .is_none();
            match self.connect(&mut inner, slot).await {
                Ok(connection) => Some((
                    connection.client.clone(),
                    Arc::clone(&connection.session),
                    connection.generation,
                    temporary,
                )),
                Err(err) => {
                    tracing::warn!(
                        "logout: could not open a connection to revoke {slot}: {}",
                        err.message
                    );
                    None
                }
            }
        };
        let Some((client, session, conn_generation, temporary)) = prepared else {
            return Some(expected_gen);
        };
        if session.has_auth_key() {
            self.sign_out_bounded(slot, &client).await;
        }
        drop(client);
        if temporary {
            let mut inner = self.inner.lock().await;
            let current = self.connection_is_current(&inner, slot, conn_generation, &session);
            drop(session);
            if current {
                self.disconnect(&mut inner, slot).await;
            }
        }
        Some(expected_gen)
    }

    /// Whether the slot's on-disk session carries an auth key (read-only, no
    /// network, no CREATE): the precondition for a best-effort remote revoke.
    async fn slot_has_auth_key_async(&self, slot: &str) -> bool {
        let home = account_dir(&self.data_dir, slot);
        tokio::task::spawn_blocking(move || db_has_auth_key(&home))
        .await
        .unwrap_or(false)
    }

    /// The bounded remote sign-out shared by both revoke paths. The outcome is
    /// logged, never propagated: a revoked key (401) or a dead network must not
    /// trap the account in the list.
    async fn sign_out_bounded(&self, slot: &str, client: &Client) {
        const REVOKE_TIMEOUT: Duration = Duration::from_secs(10);
        match tokio::time::timeout(REVOKE_TIMEOUT, self.revoke_sign_out(slot, client)).await {
            Ok(Ok(())) => {}
            Ok(Err(err)) => tracing::warn!(
                "logout: remote sign-out failed ({}), erasing locally anyway: {}",
                err.code,
                err.message
            ),
            Err(_) => tracing::warn!("logout: remote sign-out timed out, erasing locally anyway"),
        }
    }

    /// Remote sign-out with a test seam. In tests the network is never touched:
    /// the attempt is recorded (slot + whether its directory still exists, so a
    /// test can prove the revoke precedes the erase) and an optional override
    /// errors. In production it is the real `auth.logOut` RPC.
    async fn revoke_sign_out(&self, slot: &str, client: &Client) -> Result<(), UiError> {
        #[cfg(test)]
        {
            let gate = {
                let mut net = self
                    .test_net
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let _ = client;
                if net
                    .sign_out_gate
                    .as_ref()
                    .is_some_and(|gate| gate.slot == slot)
                {
                    net.sign_out_gate.take()
                } else {
                    None
                }
            };
            if let Some(gate) = gate {
                gate.parked.notify_waiters();
                gate.resume.notified().await;
            }
            let mut net = self
                .test_net
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let dir_present = account_dir(&self.data_dir, slot).exists();
            net.sign_out_attempts.push((slot.to_owned(), dir_present));
            if let Some(err) = net.sign_out_err.take() {
                return Err(err);
            }
            return Ok(());
        }
        #[cfg(not(test))]
        {
            let _ = slot;
            client.sign_out().await.map(|_| ()).map_err(UiError::from)
        }
    }

    // Reserve the sweep before dispatching any I/O. A newer window total
    // must supersede this event even when the blocking pool is backed up.
    fn request_background_unread(&self, invalidate_lazy_cache: bool) {
        if let Some(seq) = self.reserve_unread_sweep(invalidate_lazy_cache) {
            self.dispatch_unread_sweep(seq, invalidate_lazy_cache);
        }
    }

    fn dispatch_unread_sweep(&self, seq: u64, invalidate_lazy_cache: bool) {
        let Some(app) = self.app.get().cloned() else { return };
        let job = tauri::async_runtime::spawn_blocking(move || {
            use tauri::Manager;
            if let Some(tg) = app.try_state::<Telegram>() {
                tg.run_unread_sweep(seq, invalidate_lazy_cache);
            }
        });
        tauri::async_runtime::spawn(async move {
            if let Err(error) = job.await {
                tracing::error!(%error, "unread sweep failed");
            }
        });
    }

    fn apply_unread_total(&self, total: u32, counts: &[(String, u32)]) {
        crate::mem::UNREAD.store(total, std::sync::atomic::Ordering::Relaxed);
        if let Some(app) = self.app_handle() {
            crate::tray::background_counts(&app, counts);
            crate::tray::refresh_unread(&app);
        }
    }

    /// Recomputes the tray unread total, at most once per second: a burst
    /// of new messages costs one sweep, not one per event. A throttled call
    /// schedules a trailing sweep so the burst's LAST change is not lost.
    fn reserve_unread_sweep(&self, invalidate_lazy_cache: bool) -> Option<u64> {
        let Ok(mut inner) = self.inner.try_lock() else {
            self.schedule_unread_retry(invalidate_lazy_cache);
            return None;
        };
        self.begin_unread_sweep(&mut inner, invalidate_lazy_cache)
    }

    fn begin_unread_sweep(&self, inner: &mut Inner, invalidate_lazy_cache: bool) -> Option<u64> {
        let now = std::time::Instant::now();
        if inner.unread_checked.is_some_and(|last| now.duration_since(last) < UNREAD_EVERY) {
            self.schedule_unread_retry(invalidate_lazy_cache);
            return None;
        }
        inner.unread_checked = Some(now);
        if invalidate_lazy_cache {
            inner.lazy_unread_cache.clear();
        }
        Some(self.unread_sweep_seq.fetch_add(1, std::sync::atomic::Ordering::AcqRel).wrapping_add(1))
    }

    fn run_unread_sweep(&self, seq: u64, invalidate_lazy_cache: bool) {
        let slots = self.visible_slots();
        let snapshot = {
            let Ok(inner) = self.inner.try_lock() else {
                self.schedule_unread_retry(invalidate_lazy_cache);
                return;
            };
            if self.unread_sweep_seq.load(std::sync::atomic::Ordering::Acquire) != seq {
                return;
            }
            self.prepare_unread_snapshot(&inner, &slots, false, !invalidate_lazy_cache)
        };
        let (total, populated, counts) = evaluate_unread_snapshot_parts(&self.data_dir, snapshot);
        let Ok(mut inner) = self.inner.try_lock() else {
            self.schedule_unread_retry(invalidate_lazy_cache);
            return;
        };
        self.finish_unread_sweep(&mut inner, seq, total, populated, &counts);
    }

    // Every sequence is issued under inner. Check it under that same lock
    // before committing either per-slot cache entries or the aggregate.
    fn finish_unread_sweep(
        &self, inner: &mut Inner, seq: u64, total: u32,
        populated: Vec<(String, u64, i64)>, counts: &[(String, u32)],
    ) {
        if self.unread_sweep_seq.load(std::sync::atomic::Ordering::Acquire) != seq {
            return;
        }
        self.commit_lazy_unread_cache(inner, populated);
        self.apply_unread_total(total, counts);
    }

    async fn refresh_unread_async(&self, invalidate_lazy_cache: bool) {
        let slots = match self.visible_slots_async().await {
            Ok(slots) => slots,
            Err(err) => {
                tracing::warn!("could not enumerate accounts for unread refresh: {}", err.message);
                self.schedule_unread_retry(invalidate_lazy_cache);
                return;
            }
        };
        let (snapshot, sweep_seq) = {
            let mut inner = self.inner.lock().await;
            let Some(sweep_seq) = self.begin_unread_sweep(&mut inner, invalidate_lazy_cache) else {
                return;
            };
            (
                self.prepare_unread_snapshot(&inner, &slots, false, !invalidate_lazy_cache),
                sweep_seq,
            )
        };
        let data_dir = self.data_dir.clone();
        let Ok((total, populated, counts)) = tauri::async_runtime::spawn_blocking(move || {
            evaluate_unread_snapshot_parts(&data_dir, snapshot)
        }).await else {
            self.schedule_unread_retry(invalidate_lazy_cache);
            return;
        };
        let mut inner = self.inner.lock().await;
        self.finish_unread_sweep(&mut inner, sweep_seq, total, populated, &counts);
    }

    fn request_unread_refresh(&self, inner: &mut Inner) {
        if self.app.get().is_some() && let Some(seq) = self.begin_unread_sweep(inner, true) {
            self.dispatch_unread_sweep(seq, true);
        } else {
            // Login or removal changes the set of accounts immediately. Even
            // if the replacement sweep was throttled, an older aggregate must
            // never publish counts for a slot that has already been removed.
            self.unread_sweep_seq.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        }
    }

    /// One delayed sweep at a time: without it the throttle's leading edge
    /// could swallow the final change of a burst (or a busy lock could drop
    /// a recompute) and the tray would stay stale until the next event.
    fn schedule_unread_retry(&self, invalidate_lazy_cache: bool) {
        let Some(app) = self.app.get() else { return };
        if !self.unread_trailing.request(invalidate_lazy_cache) {
            return;
        }
        let app = app.clone();
        spawn_logged("unread-retry", async move {
            tokio::time::sleep(UNREAD_EVERY).await;
            use tauri::Manager;
            if let Some(tg) = app.try_state::<Telegram>() {
                tg.request_background_unread(tg.unread_trailing.take());
            }
        });
    }

    fn app_handle(&self) -> Option<tauri::AppHandle> {
        self.app.get().cloned()
    }
}

impl Accounts {
    /// One get_messages_by_id per peer per short window: a chat full of
    /// photos opens with dozens of concurrent picture requests, and each
    /// used to cost its own round-trip. The first request for a peer starts
    /// the collector; the rest wait for their id's result. Per-message TTL
    /// gating and per-file download limits stay with the caller. Without an
    /// app handle (tests) the fetch is direct, one id per call.
    pub(crate) async fn fetch_message_coalesced(
        &self,
        handles: &Handles,
        peer_id: i64,
        message_id: i32,
    ) -> Result<Option<grammers_client::message::Message>, UiError> {
        if self.app.get().is_none() {
            // No app (tests): direct single fetch.
            return crate::download::timed(
                "message metadata",
                crate::download::METADATA_TIMEOUT,
                async {
                    let peer = crate::chats::resolve_peer(handles, peer_id).await?;
                    Ok(handles
                        .client
                        .get_messages_by_id(peer, &[message_id])
                        .await?
                        .into_iter()
                        .next()
                        .flatten())
                },
            )
            .await;
        }
        if !self.slot_is_current(&handles.slot, handles.generation) {
            return Err(UiError::new(
                "ACCOUNT_GONE",
                "account slot changed before picture batch fetch",
            ));
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        // The slot + lifecycle generation ride with the Handles: two accounts or
        // two lifecycles of the same slot never share a picture batch.
        let key = (handles.slot.clone(), handles.generation, peer_id);
        let first = {
            let mut batches = self
                .image_batches
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let entry = batches
                .entry(key.clone())
                .or_insert_with(|| (handles.clone(), Vec::new()));
            entry.1.push((message_id, tx));
            entry.1.len() == 1
        };
        if first {
            let batches = Arc::clone(&self.image_batches);
            spawn_logged("picture-batch", async move {
                tokio::time::sleep(Duration::from_millis(50)).await;
                let Some((handles, batch)) = batches
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .remove(&key)
                else {
                    return;
                };
                // Duplicate ids in one window are retries, and one call takes
                // at most 100 ids: dedupe, then chunk. Key by id afterwards —
                // the response order is not guaranteed.
                let result = crate::download::timed(
                    "message metadata",
                    crate::download::METADATA_TIMEOUT,
                    async {
                        let peer = crate::chats::resolve_peer(&handles, peer_id).await?;
                        let ids = unique_chunks(
                            batch.iter().map(|(id, _)| *id),
                            MESSAGE_ID_CHUNK,
                        );
                        let mut by_id = HashMap::new();
                        for chunk in ids {
                            let messages =
                                handles.client.get_messages_by_id(peer, &chunk).await?;
                            by_id.extend(
                                messages
                                    .into_iter()
                                    .flatten()
                                    .map(|message| (message.id(), message)),
                            );
                        }
                        Ok(by_id)
                    },
                )
                .await;
                deliver_picture_batch(batch, result);
            });
        }
        // The batch task bounds its own RPC; this outer bound also covers a
        // collector that never runs (runtime shutdown, panicked spawn).
        crate::download::timed(
            "message metadata",
            crate::download::METADATA_TIMEOUT + Duration::from_secs(5),
            async move {
                match rx.await {
                    Ok(result) => result,
                    Err(_) => Err(UiError::internal("picture batch was dropped")),
                }
            },
        )
        .await
    }

    /// Single-flight for the picture/avatar/emoji paths: concurrent requests for
    /// the same (slot, generation, key) wait on ONE leader instead of each
    /// spending its own round-trip. The leader's result is cloned to every
    /// waiter; a dropped leader errors them instead of leaving them hanging.
    pub(crate) async fn media_flight<F, Fut>(
        &self,
        key: MediaKey,
        work: F,
    ) -> Result<String, UiError>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<String, UiError>>,
    {
        let (flight, leader) = {
            let mut flights = self
                .media_flights
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            match flights.get(&key) {
                Some(flight) => (Arc::clone(flight), false),
                None => {
                    let flight = Arc::new(crate::download::SharedFlight::new());
                    flights.insert(key.clone(), Arc::clone(&flight));
                    (flight, true)
                }
            }
        };
        if !leader {
            return flight.wait().await;
        }
        let mut guard = MediaFlightLeader {
            tg: self,
            key,
            flight,
            done: false,
        };
        let result = work().await;
        guard.finish(result.clone());
        result
    }

    /// Drops a finished media flight, but only if it still names THIS leader:
    /// a newer flight for the same key must survive the old one's cleanup.
    fn remove_media_flight(
        &self,
        key: &MediaKey,
        flight: &Arc<crate::download::SharedFlight<String>>,
    ) {
        let mut flights = self
            .media_flights
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if flights
            .get(key)
            .is_some_and(|current| Arc::ptr_eq(current, flight))
        {
            flights.remove(key);
        }
    }

    /// One batched `GetCustomEmojiDocuments` lookup. Ids collected within the
    /// 50 ms window (at most 200) cost ONE invoke, and it runs outside the
    /// thumbnail pool: batching must never hold a permit pictures need.
    pub(crate) async fn emoji_document(
        &self,
        handles: &Handles,
        document_id: i64,
    ) -> Result<crate::media::ImageSource, UiError> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let key = (handles.slot.clone(), handles.generation);
        let mut flush = None;
        let first = {
            let mut batches = self
                .emoji_batches
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let batch = batches.entry(key.clone()).or_insert_with(|| EmojiBatch {
                handles: handles.clone(),
                ids: Vec::new(),
                waiters: Vec::new(),
            });
            batch.ids.push(document_id);
            batch.waiters.push((document_id, tx));
            let first = batch.ids.len() == 1;
            let full = batch.ids.len() >= EMOJI_ID_CHUNK;
            if full {
                // A full window flushes at once instead of waiting out the timer.
                flush = batches.remove(&key);
            }
            first
        };
        // `first ⇒ len == 1 < EMOJI_ID_CHUNK`, so a first caller can never
        // have triggered the immediate full-window flush: `first` alone is the
        // whole condition.
        if first {
            let batches = Arc::clone(&self.emoji_batches);
            spawn_logged("emoji-batch", async move {
                tokio::time::sleep(EMOJI_BATCH_WINDOW).await;
                let Some(batch) = batches
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .remove(&key)
                else {
                    return;
                };
                run_emoji_batch(batch).await;
            });
        }
        if let Some(batch) = flush {
            spawn_logged("emoji-batch", async move {
                run_emoji_batch(batch).await;
            });
        }
        // The batch task bounds its own RPC; this outer bound also covers a
        // collector that never runs (runtime shutdown, panicked spawn).
        crate::download::timed(
            "emoji metadata",
            crate::download::METADATA_TIMEOUT + Duration::from_secs(5),
            async move {
                match rx.await {
                    Ok(result) => result,
                    Err(_) => Err(UiError::internal("the emoji batch was dropped")),
                }
            },
        )
        .await
    }

    /// Joins (or starts) the one shared download of a message file. The key
    /// carries the lifecycle generation: a logout/switch never reuses another
    /// account's in-flight download.
    pub(crate) fn join_file_flight<'a>(
        &'a self,
        slot: &str,
        generation: u64,
        peer_id: i64,
        message_id: i32,
    ) -> FileCall<'a> {
        self.join_file_flight_with_token(
            slot,
            generation,
            peer_id,
            message_id,
            Arc::new(crate::download::CancelToken::new()),
        )
    }

    pub(crate) fn join_file_flight_with_token(
        &self,
        slot: &str,
        generation: u64,
        peer_id: i64,
        message_id: i32,
        token: Arc<crate::download::CancelToken>,
    ) -> FileCall<'_> {
        let key = FileKey {
            slot: slot.to_owned(),
            generation,
            peer_id,
            message_id,
        };
        let (flight, leader) = {
            let mut flights = self.file_flights.lock().unwrap_or_else(|e| e.into_inner());
            match flights.get(&key) {
                Some(flight) if flight.try_join(&token) => (Arc::clone(flight), false),
                _ => {
                    let flight = Arc::new(FileFlight::new(Arc::clone(&token)));
                    flights.insert(key.clone(), Arc::clone(&flight));
                    (flight, true)
                }
            }
        };
        FileCall {
            tg: self,
            key,
            flight,
            token,
            leader,
            joined: true,
            published: false,
        }
    }

    /// Drops a finished flight, but only if it still names THIS download: a
    /// newer flight for the same key must survive the old one's cleanup.
    fn remove_file_flight(&self, key: &FileKey, flight: &Arc<FileFlight>) {
        let mut flights = self
            .file_flights
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if flights
            .get(key)
            .is_some_and(|current| Arc::ptr_eq(current, flight))
        {
            flights.remove(key);
        }
    }

    /// The live shared download of one message in the slot's current lifecycle
    /// generation so a stale cancel from a prior incarnation cannot abort a
    /// replacement account's transfer.
    fn file_flight_for(&self, slot: &str, peer_id: i64, message_id: i32) -> Option<Arc<FileFlight>> {
        let lifecycle_generation = self.lifecycle_gen(slot);
        let flights = self
            .file_flights
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        flights
            .iter()
            .find(|(key, _)| {
                key.slot == slot
                    && key.generation == lifecycle_generation
                    && key.peer_id == peer_id
                    && key.message_id == message_id
            })
            .map(|(_, flight)| Arc::clone(flight))
    }

    /// Recomputes the unread total now (UI actions, the 60s lazy-unread sweep,
    /// and the update task call this); the one-second throttle may still apply,
    /// with a trailing sweep guaranteed.
    pub fn recompute_unread(&self) {
        if let Some(seq) = self.reserve_unread_sweep(true) {
            self.run_unread_sweep(seq, true);
        }
    }

    /// Keeps the WAL files bounded: nothing checkpointed them before, so a
    /// long-running session grew the -wal sidecar without limit. PASSIVE
    /// never blocks writers; a busy database simply checkpoints next time.
    pub fn checkpoint_caches(&self) {
        for slot in self.known_slots() {
            let path = account_dir(&self.data_dir, &slot).join(DB_FILE);
            let Some(conn) = maintenance_conn(&path) else {
                continue;
            };
            // wal_checkpoint returns (busy, log, checkpointed); a non-zero busy
            // means another connection held the WAL — log it and move on, the
            // next pass checkpoints whatever is free now.
            match conn.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            }) {
                Ok((busy, _log, _checkpointed)) => {
                    if busy != 0 {
                        tracing::debug!("checkpoint: WAL busy for slot {slot}, will retry next pass");
                    }
                }
                Err(err) => tracing::debug!("checkpoint: slot {slot} failed: {err}"),
            }
            // RAM wave 1: release the clean pages this pass pulled into the
            // maintenance connection's cache. Best-effort, never fatal.
            if let Err(err) = conn.execute_batch("PRAGMA shrink_memory") {
                tracing::debug!("checkpoint: shrink_memory slot {slot}: {err}");
            }
        }
    }

    /// RAM wave 1: releases SQLite's clean page-cache pages on every account
    /// database when the window minimizes or goes to the tray (webview.rs).
    /// Lock-free and best-effort: like `checkpoint_caches`, slots come from disk
    /// and each gets its own short-lived maintenance connection, so a busy
    /// account never stalls the caller. Never takes the manager lock. Covers
    /// the lazy (disk-only) slots; the LIVE connections are trimmed by
    /// `shrink_live_caches` — shrink_memory is per-connection.
    #[cfg(test)]
    pub fn shrink_memory(&self) {
        shrink_caches(&self.data_dir);
    }

    /// RAM wave 1 (live pass): `PRAGMA shrink_memory` is per-connection, so the
    /// maintenance passes above only trim their own short-lived connections —
    /// the live accounts' page caches (up to 1 MiB each) would stay untouched.
    /// This clones the live `Db` handles out of the manager lock (the `Handles`
    /// pattern: cheap to clone, see `active_cache_dir`), RELEASES the lock, and
    /// only then locks each database on the blocking pool. Lock order stays
    /// inner -> Db with no inversion: inner is dropped before any Db lock, and
    /// a concurrent switch/logout simply means a cloned handle shrinks a
    /// connection that is being retired — harmless. Lazy accounts
    /// (`connection == None`) are covered by the disk-side passes instead.
    pub async fn shrink_live_caches(&self) {
        let (dbs, sessions): (Vec<Db>, Vec<Arc<SqliteSession>>) = {
            let inner = self.inner.lock().await;
            inner
                .accounts
                .values()
                .filter_map(|account| {
                    account
                        .connection
                        .as_ref()
                        .map(|conn| (conn.db.clone(), Arc::clone(&conn.session)))
                })
                .unzip()
        };
        for session in &sessions {
            session.shrink_memory();
        }
        {
            self.reaction_cache_epoch
                .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
            let mut reactions = self.reaction_state.write();
            reactions.clear();
            reactions.shrink_to_fit();
        }
        crate::chats::clear_all_birthday_caches();
        crate::net::hysteria2::prune_closed_connections();
        crate::local_channels::prune_idle_refresh_locks();
        crate::stickers::clear_picker_cache();
        crate::ai_tools::clear_cache();
        crate::inline_bots::clear_cache();
        self.offline_warmup
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        {
            let mut breakdowns = self
                .storage_breakdowns
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            breakdowns.clear();
            breakdowns.shrink_to_fit();
        }
        let _ = tauri::async_runtime::spawn_blocking(move || store::shrink_dbs(&dbs)).await;
    }

    /// One account's media tree by its slot — the media commands use the
    /// slot captured in their Handles, never a busy-lock guess.
    pub fn cache_dir_for(&self, slot: &str) -> PathBuf {
        media_dir(&self.cache_dir, slot)
    }

    /// Return a ticket every 64 writes within this account's lifetime. A slow
    /// worker gets a weak ticket so that a logout can cancel a queued sweep.
    pub(crate) fn record_thumbnail_write(
        &self,
        slot: &str,
        generation: u64,
    ) -> Option<std::sync::Weak<()>> {
        validate_slot(slot).ok()?;
        let lifecycle = self.slot_lifecycle.read();
        if lifecycle.get(slot).copied().unwrap_or(0) != generation {
            return None;
        }
        let mut counters = self.thumbnail_writes.lock().unwrap_or_else(|e| e.into_inner());
        let (count, ticket) = counters.entry(slot.to_owned()).or_default();
        *count += 1;
        if *count < 64 {
            return None;
        }
        *count = 0;
        Some(Arc::downgrade(ticket))
    }

    pub(crate) async fn begin_message_cache_access(
        &self,
        slot: Option<&str>,
        peer_id: i64,
        message_id: i32,
    ) -> Result<(String, crate::media_cache::Lease), UiError> {
        let slot = match slot {
            Some(slot) => slot.to_owned(),
            None => {
                let inner = self.inner.lock().await;
                self.active_slot(&inner)?
            }
        };
        validate_slot(&slot)?;
        let lease = self.message_cache.access(&slot, peer_id, message_id)?;
        let registry = self.message_cache.clone();
        let marker_slot = slot.clone();
        let blocking_lease = lease.clone();
        tokio::task::spawn_blocking(move || {
            let _lease = blocking_lease;
            registry.reload_stale(&marker_slot, peer_id, message_id)
        })
            .await
            .map_err(UiError::internal)?
            .map_err(UiError::internal)?;
        Ok((slot, lease))
    }

    /// Acquire before uploading a replacement. No old download can publish
    /// while the server attachment and its local cache are being replaced.
    pub(crate) fn lock_message_media_edit(&self, slot: &str, peer_id: i64, id: i32) -> Result<crate::media_cache::Lease, UiError> {
        if peer_id == 0 || id <= 0 || !self.is_registered_slot(slot)? {
            return Err(UiError::new("MEDIA_CACHE_TARGET", "invalid message cache target"));
        }
        self.message_cache.evict(slot, peer_id, &[id])
    }

    pub(crate) async fn mark_message_media_edit_pending(
        &self,
        slot: &str,
        peer_id: i64,
        id: i32,
    ) -> Result<(), UiError> {
        let registry = self.message_cache.clone();
        let marker_slot = slot.to_owned();
        tokio::task::spawn_blocking(move || registry.start_edit(&marker_slot, peer_id, id))
            .await
            .map_err(UiError::internal)?
            .map_err(UiError::internal)
    }

    pub(crate) async fn finish_message_media_edit(
        &self, slot: &str, peer_id: i64, id: i32, lease: crate::media_cache::Lease,
    ) -> Result<(), UiError> {
        validate_slot(slot)?;
        let guard = self.lock_slot_db(slot).await;
        // The server has accepted the edit, so this per-message disposable
        // cache must be cleared even if the account generation changed while
        // the RPC was in flight. The slot guard serializes this with logout;
        // remove() never creates the directory if logout already erased it.
        let root = self.cache_dir.clone();
        let slot = slot.to_owned();
        let registry = self.message_cache.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let (_guard, _lease) = (guard, lease);
            let removed = crate::media_cache::remove(&root, &slot, peer_id, vec![id])?;
            crate::media_cache::finish_edit_eviction(&registry, &slot, peer_id, id, &removed)
        }).await.map_err(UiError::internal)?
    }

    pub async fn evict_message_media_cache(
        &self,
        slot: &str,
        peer_id: i64,
        message_id: i32,
        album: bool,
    ) -> Result<crate::media_cache::MediaCacheEviction, UiError> {
        if peer_id == 0 || message_id <= 0 {
            return Err(UiError::new("MEDIA_CACHE_TARGET", "invalid message cache target"));
        }
        let generation = self.lifecycle_gen(slot);
        if !self.is_registered_slot(slot)? {
            return Err(UiError::new("ACCOUNT_GONE", "the account is not available"));
        }
        let ids = if album {
            self.with_slot_db_local(Some(slot), move |conn| {
                cache::album_media_cache_ids(conn, peer_id, message_id).map_err(UiError::from)
            }).await?
        } else {
            vec![message_id]
        };

        // Keep account erase serialized with the filesystem walk. Do not
        // leave a database connection or its SQLite mutex open for the walk.
        let slot_guard = self.lock_slot_db(slot).await;
        if !self.slot_is_current(slot, generation) || self.is_logging_out(slot) {
            return Err(UiError::new("ACCOUNT_GONE", "the account is not available"));
        }
        let lease = self.message_cache.evict(slot, peer_id, &ids)?;
        let root = self.cache_dir.clone();
        let registry = self.message_cache.clone();
        let slot = slot.to_owned();
        tauri::async_runtime::spawn_blocking(move || {
            let (_lease, _slot_guard) = (lease, slot_guard);
            let result = crate::media_cache::remove(&root, &slot, peer_id, ids)?;
            if result.failed_paths == 0 {
                registry.clear_after_eviction(&slot, peer_id, &result.message_ids)?;
            }
            Ok(result)
        }).await.map_err(UiError::internal)?
    }

    /// The active account's media tree, resolved UNDER the lock: a pending
    /// login or the first-run scratch slot gets its own tree too, and a busy
    /// moment never redirects the walk/clear into another account's files.
    pub async fn active_cache_dir(&self) -> PathBuf {
        let slot = {
            let inner = self.inner.lock().await;
            match &inner.adding {
                Some(slot) => slot.clone(),
                None if inner.active.is_empty() => "0".to_owned(),
                None => inner.active.clone(),
            }
        };
        media_dir(&self.cache_dir, &slot)
    }

    /// Bytes of downloaded pictures, avatars and media kept on disk, for
    /// the active account's cache tree plus shared local picker thumbnails.
    pub async fn cache_size(&self) -> u64 {
        let clearable = match self.cache_breakdown(None).await {
            Ok(value) => value.clearable_bytes(),
            Err(_) => return 0,
        };
        let thumbs_dir = crate::media_picker::local_thumbs_dir(&self.cache_dir);
        clearable.saturating_add(tauri::async_runtime::spawn_blocking(move || dir_size(&thumbs_dir))
            .await
            .unwrap_or(0))
    }

    /// Read local media kinds without opening a Telegram connection. SQLite
    /// pages and preserved media are accounted separately and never clearable.
    pub async fn cache_breakdown(&self, slot: Option<&str>) -> Result<crate::media_cache::CacheBreakdown, UiError> {
        let slot = match slot { Some(slot) => slot.to_owned(), None => self.active_slot_name().await };
        validate_slot(&slot)?;
        if self.slot_hidden_async(&slot).await? || self.is_logging_out(&slot) || slot.starts_with(PENDING_PREFIX) {
            return Err(UiError::new("ACCOUNT_GONE", "the account is not available"));
        }
        let generation = self.lifecycle_gen(&slot);
        let key = (slot.clone(), generation);
        if let Some((at, value)) = self.storage_breakdowns.lock().unwrap_or_else(|e| e.into_inner()).get(&key) {
            if at.elapsed() < Duration::from_secs(5) { return Ok(value.clone()); }
        }
        let dir = media_dir(&self.cache_dir, &slot);
        let db = account_dir(&self.data_dir, &slot).join(DB_FILE);
        let index = self.with_slot_db_local(Some(&slot), move |conn| {
            crate::media_cache::breakdown::CacheIndex::load(conn)
        }).await?;
        // Snapshot the DB-backed inventory index, then release its connection
        // before traversing the cache tree. Large accounts can have many files,
        // and the filesystem walk must not hold the writer lock or block an
        // async runtime worker.
        let result = tauri::async_runtime::spawn_blocking(move || {
            crate::media_cache::breakdown::inventory(&index, &dir, &db)
        }).await.map_err(UiError::internal)?;
        let current_generation = self.slot_lifecycle.read().get(&slot).copied().unwrap_or(0);
        if current_generation != generation
            || self.slot_hidden_async(&slot).await?
            || self.is_logging_out(&slot)
        {
            return Err(UiError::new("ACCOUNT_GONE", "the account is not available"));
        }
        self.storage_breakdowns.lock().unwrap_or_else(|e| e.into_inner()).insert(key, (std::time::Instant::now(), result.clone()));
        Ok(result)
    }

    /// Deletes the target (or active) account's downloaded media; it is fetched
    /// again when needed. Files in use (a video playing right now) are skipped.
    /// Preserved anti-delete media is never evicted (see `clear_cache_tree`).
    pub async fn clear_cache(&self, slot: Option<&str>) -> Result<u64, UiError> {
        let slot = match slot { Some(slot) => slot.to_owned(), None => self.active_slot_name().await };
        validate_slot(&slot)?;
        self.clear_cache_files(&slot, None).await?;
        // Compact only the requested slot through the same lifecycle and DB
        // locks as the cache index. This prevents a single-account clear from
        // opening writable maintenance handles for hidden or logging-out
        // accounts elsewhere on disk.
        let compact_slot = slot.clone();
        self.with_slot_db_local(Some(&slot), move |conn| {
            compact_cache_connection(conn, &compact_slot);
            Ok(())
        }).await?;
        // shrink_memory is per connection and best-effort; it does not mutate
        // database rows and skips any live handle currently in use.
        self.shrink_live_caches().await;
        let remaining = self.cache_breakdown(Some(&slot)).await?.clearable_bytes();
        let thumbs_dir = crate::media_picker::local_thumbs_dir(&self.cache_dir);
        Ok(remaining.saturating_add(tauri::async_runtime::spawn_blocking(move || dir_size(&thumbs_dir)).await.unwrap_or(0)))
    }

    pub async fn clear_cache_categories(&self, slot: Option<&str>, categories: Vec<crate::media_cache::CacheCategory>) -> Result<crate::media_cache::CacheBreakdown, UiError> {
        if categories.is_empty() {
            return Err(UiError::new("CACHE_CATEGORY_EMPTY", "choose a cache category"));
        }
        let slot = match slot { Some(slot) => slot.to_owned(), None => self.active_slot_name().await };
        validate_slot(&slot)?;
        self.clear_cache_files(&slot, Some(categories)).await?;
        self.cache_breakdown(Some(&slot)).await
    }

    async fn clear_cache_files(&self, slot: &str, categories: Option<Vec<crate::media_cache::CacheCategory>>) -> Result<(), UiError> {
        let dir = media_dir(&self.cache_dir, slot);
        let media_root = self.cache_dir.clone();
        // Fail closed if the retained-path index cannot be read. Keep the
        // connection lock while sweeping so retained-row writes cannot race it.
        self.with_slot_db_local(Some(slot), move |conn| {
            let index = crate::media_cache::breakdown::CacheIndex::load(conn)?;
            let thumbs = crate::media_picker::local_thumbs_dir(&media_root);
            if categories.is_none() && !index.preserves_under(&thumbs) {
                crate::media_picker::clear_local_thumbs_dir(&media_root);
            }
            clear_cache_tree_checked(&dir, &dir, Some(&index), categories.as_deref());
            Ok(())
        }).await?;
        self.storage_breakdowns.lock().unwrap_or_else(|e| e.into_inner()).retain(|(cached_slot, _), _| cached_slot != slot);
        Ok(())
    }
}

/// A full sweep (timer or explicit invalidation) always wins when coalesced
/// with a live event. Taking the request atomically re-arms the trailing edge.
#[derive(Default)]
struct UnreadRetry(std::sync::atomic::AtomicU8);

impl UnreadRetry {
    const LIVE: u8 = 1;
    const FULL: u8 = 2;

    fn request(&self, invalidate: bool) -> bool {
        let mode = if invalidate { Self::FULL } else { Self::LIVE };
        self.0.fetch_max(mode, std::sync::atomic::Ordering::AcqRel) == 0
    }

    fn take(&self) -> bool {
        self.0.swap(0, std::sync::atomic::Ordering::AcqRel) == Self::FULL
    }
}

struct UnreadSnapshot {
    live: Vec<(String, Db)>,
    cached_counts: Vec<(String, u32)>,
    lazy_to_read: Vec<(String, u64)>,
}

fn evaluate_unread_snapshot_parts(
    data_dir: &Path,
    snapshot: UnreadSnapshot,
) -> (u32, Vec<(String, u64, i64)>, Vec<(String, u32)>) {
    let mut counts = snapshot.cached_counts;
    for (slot, db) in snapshot.live {
        if let Ok(conn) = db.lock() {
            if let Ok(count) = cache::unread_unmuted(&conn) {
                counts.push((slot, count));
            }
        }
    }
    let mut populated = Vec::with_capacity(snapshot.lazy_to_read.len());
    for (slot, expected_gen) in snapshot.lazy_to_read {
        if let Ok(db) = store::open_light(account_dir(data_dir, &slot).join(DB_FILE)) {
            if let Ok(conn) = db.lock() {
                if let Ok(count) = cache::unread_unmuted(&conn) {
                    counts.push((slot.clone(), count));
                    populated.push((slot, expected_gen, i64::from(count)));
                }
            }
        }
    }
    let total = counts.iter().fold(0u32, |sum, (_, n)| sum.saturating_add(*n));
    (total, populated, counts)
}

/// The account directories on disk, pending logins excluded. Free-standing so
/// the maintenance passes below run without the manager lock — or a Telegram.
fn account_slots(data_dir: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(data_dir.join(ACCOUNTS_DIR)) else {
        return Vec::new();
    };
    entries
        .filter_map(Result::ok)
        .filter(|entry| {
            std::fs::symlink_metadata(entry.path())
                .is_ok_and(|meta| meta.is_dir() && !is_link(&meta))
        })
        .filter(|entry| {
            entry
                .file_name()
                .to_str()
                .is_some_and(|name| !name.starts_with(PENDING_PREFIX) && validate_slot(name).is_ok())
        })
        .filter_map(|entry| entry.file_name().into_string().ok())
        .collect()
}

/// B7: a maintenance pass needs a WRITE connection — a read-only handle makes
/// `wal_checkpoint` a silent no-op (SQLITE_READONLY). No CREATE: a missing file
/// is skipped, never created; no journal-mode change and no migrations, this is
/// a maintenance pass over an existing database. The caller never holds the
/// manager lock: slots come from disk, exactly like `checkpoint_caches`.
fn maintenance_conn(path: &Path) -> Option<rusqlite::Connection> {
    let dir = std::fs::symlink_metadata(path.parent()?).ok()?;
    let db = std::fs::symlink_metadata(path).ok()?;
    if !dir.is_dir() || is_link(&dir) || !db.is_file() || is_link(&db) {
        return None;
    }
    let conn = match rusqlite::Connection::open_with_flags(
        path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE,
    ) {
        Ok(conn) => conn,
        Err(err) => {
            // A missing database is the ordinary lazy case (the account was
            // never opened); any other failure is worth a debug line instead
            // of vanishing silently. The pass is best-effort either way.
            if path.exists() {
                tracing::debug!("maintenance: cannot open {}: {err}", path.display());
            }
            return None;
        }
    };
    let _ = conn.busy_timeout(Duration::from_secs(5));
    // Uniformity with store::connect: a TRUNCATE checkpoint below zeroes the
    // sidecar anyway, so this bound only governs NON-truncating autocheckpoint
    // passes through this short-lived handle.
    let _ = conn.pragma_update(None, "journal_size_limit", 4194304);
    Some(conn)
}

/// RAM wave 1: releases SQLite's clean page-cache pages on every account
/// database. Best-effort — a busy or missing database is skipped and logged at
/// debug, never an error. Takes no manager lock (see `maintenance_conn`).
#[cfg(test)]
fn shrink_caches(data_dir: &Path) {
    for slot in account_slots(data_dir) {
        let path = account_dir(data_dir, &slot).join(DB_FILE);
        let Some(conn) = maintenance_conn(&path) else {
            continue;
        };
        if let Err(err) = conn.execute_batch("PRAGMA shrink_memory") {
            tracing::debug!("shrink_memory: slot {slot}: {err}");
        }
    }
}

/// The database side of `clear_cache`, called through `with_slot_db_local` so
/// writes share the live writer lock and sleeping slots are serialized with
/// logout/erase. Errors remain best-effort, matching the previous maintenance
/// pass, but the operation cannot touch another account's database.
fn compact_cache_connection(conn: &rusqlite::Connection, slot: &str) {
    match conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, i64>(1)?,
            row.get::<_, i64>(2)?,
        ))
    }) {
        Ok((busy, _log, _checkpointed)) => {
            if busy != 0 {
                tracing::debug!("compact: WAL busy for slot {slot}, will retry next pass");
            }
        }
        Err(err) => tracing::debug!("compact: checkpoint slot {slot}: {err}"),
    }
    if let Err(err) = prune_unused_peer_info(conn) {
        tracing::debug!("compact: peer_info slot {slot}: {err}");
    }
    if let Err(err) = conn.execute_batch("PRAGMA shrink_memory") {
        tracing::debug!("compact: shrink_memory slot {slot}: {err}");
    }
}

/// RAM wave 1: drops `peer_info` rows nothing local references. Conservative by
/// construction — the self peer (subtype bit 1, needed to recover the account
/// identity offline, see `self_id_from_peer_info`) and every peer present in
/// a dialog, local channel, pending send, local pin or cached message (peer
/// or sender) are never deleted. Users/chats with `subtype IS NULL` are pruned
/// when unreferenced. A dropped row only loses a cached access hash, which
/// grammers re-caches from the next server payload. SQL only: anti-delete
/// files under `deleted_media` are never touched.
fn prune_unused_peer_info(conn: &rusqlite::Connection) -> rusqlite::Result<usize> {
    conn.execute(
        "DELETE FROM peer_info
         WHERE (COALESCE(subtype, 0) & 1) = 0
           AND peer_id NOT IN (SELECT peer_id FROM dialogs)
           AND peer_id NOT IN (SELECT peer_id FROM local_channels)
           AND NOT EXISTS (SELECT 1 FROM outgoing_queue WHERE outgoing_queue.peer_id = peer_info.peer_id)
           AND NOT EXISTS (SELECT 1 FROM local_message_pins WHERE local_message_pins.peer_id = peer_info.peer_id)
           AND NOT EXISTS (SELECT 1 FROM messages WHERE messages.peer_id = peer_info.peer_id)
           AND NOT EXISTS (SELECT 1 FROM messages WHERE messages.sender_id = peer_info.peer_id)",
        [],
    )
}

/// Total bytes of a directory tree; unreadable entries count as zero.
/// A-M13: never follows symlinks/junctions (no-follow metadata + is_link), so a
/// planted link cannot pull an external target into the sum and a cyclic
/// junction cannot overflow the stack.
fn dir_size(dir: &Path) -> u64 {
    if std::fs::symlink_metadata(dir).is_ok_and(|meta| is_link(&meta)) {
        return 0;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    entries
        .filter_map(Result::ok)
        .map(|entry| {
            // Preserved anti-delete media is never removed by `clear_cache_tree`,
            // so exclude it from reported clearable cache size.
            if entry.file_name().to_str() == Some("deleted_media") {
                return 0;
            }
            // DirEntry metadata does not follow links. On Windows it is
            // already available from the directory enumeration.
            let Ok(meta) = entry.metadata() else {
                return 0;
            };
            if is_link(&meta) {
                return 0;
            }
            if meta.is_dir() {
                dir_size(&entry.path())
            } else {
                meta.len()
            }
        })
        .sum()
}

/// Deletes a downloaded media tree, skipping `deleted_media`: the preserved
/// attachments of deleted messages cannot be fetched from Telegram again,
fn clear_cache_tree_checked(dir: &Path, root: &Path, protected: Option<&crate::media_cache::breakdown::CacheIndex>, categories: Option<&[crate::media_cache::CacheCategory]>) {
    // A link at the root is skipped outright: descending would walk the target.
    if std::fs::symlink_metadata(dir).is_ok_and(|meta| is_link(&meta)) {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.filter_map(Result::ok) {
        let path = entry.path();
        // Preserved anti-delete media is never evicted, link or not. Only the
        // orphaned partial copies inside it are garbage (C-3).
        if entry.file_name().to_str() == Some("deleted_media") {
            if std::fs::symlink_metadata(&path).is_ok_and(|meta| !is_link(&meta)) {
                sweep_partial_preservations(&path);
            }
            continue;
        }
        if protected.is_some_and(|index| index.protects(root, &path)) {
            continue;
        }
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if is_link(&meta) {
            // Links do not contribute bytes to an inventory category.
            if categories.is_some() { continue; }
            // Remove the link itself; the target outside the tree is untouched.
            let _ = std::fs::remove_file(&path).or_else(|_| std::fs::remove_dir(&path));
            continue;
        }
        if meta.is_dir() {
            clear_cache_tree_checked(&path, root, protected, categories);
            let _ = std::fs::remove_dir(&path);
        } else {
            if let Some(categories) = categories {
                if !protected.and_then(|index| index.category(root, &path)).is_some_and(|category| categories.contains(&category)) {
                    continue;
                }
            }
            let is_part = path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("part") || ext.eq_ignore_ascii_case("oxipart"));
            if is_part {
                let is_stale = meta
                    .modified()
                    .ok()
                    .and_then(|m| std::time::SystemTime::now().duration_since(m).ok())
                    .is_some_and(|age| age >= std::time::Duration::from_secs(60 * 60));
                if !is_stale {
                    continue;
                }
            }
            let _ = std::fs::remove_file(&path);
        }
    }
}

/// C-3: inside `deleted_media`, only OUR interrupted partial copies are
/// garbage. The name pattern is `<id>.<pid>.<seq>[.ext].part` (see
/// `media::unique_partial`); a legacy final preserved file may itself end in
/// `.part` (sender-controlled names were allowed before the denylist), so a
/// bare `*.part` is NOT safe to delete. Final preserved files are never
/// touched. Links inside retained storage are unlinked without following them.
fn is_our_partial_name(name: &std::ffi::OsStr) -> bool {
    let Some(name) = name.to_str() else {
        return false;
    };
    let parts: Vec<&str> = name.split('.').collect();
    let (msg, pid, seq) = match parts.as_slice() {
        [msg, pid, seq, "part"] => (msg, pid, seq),
        [msg, pid, seq, ext, "part"]
            if (1..=8).contains(&ext.len()) && ext.bytes().all(|b| b.is_ascii_alphanumeric()) =>
        {
            (msg, pid, seq)
        }
        _ => return false,
    };
    !msg.starts_with('+')
        && msg.parse::<i64>().is_ok()
        && !pid.starts_with('+')
        && pid.parse::<u32>().is_ok()
        && !seq.starts_with('+')
        && seq.parse::<u64>().is_ok()
}

fn sweep_partial_preservations(dir: &Path) {
    // Only an abandoned copy is garbage: a fresh partial may still be
    // downloading, and deleting it would lose the attachment on rename.
    const STALE_PART_AGE: std::time::Duration = std::time::Duration::from_secs(60 * 60);
    let now = std::time::SystemTime::now();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.filter_map(Result::ok) {
        let path = entry.path();
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if is_link(&meta) {
            // Never traverse retained-storage links, but remove the link entry
            // itself so a planted junction cannot survive cache maintenance.
            // The external target remains untouched.
            let _ = std::fs::remove_file(&path).or_else(|_| std::fs::remove_dir(&path));
            continue;
        }
        if meta.is_dir() {
            sweep_partial_preservations(&path);
        } else if path
            .file_name()
            .is_some_and(is_our_partial_name)
            && meta
                .modified()
                .ok()
                .and_then(|modified| now.duration_since(modified).ok())
                .is_some_and(|age| age >= STALE_PART_AGE)
        {
            let _ = std::fs::remove_file(&path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::chats::DialogRow;
    use crate::updates::{UiEvent, UiEventEnvelope};

    /// A fresh temp tree per test: parallel tests must not share one.
    fn tree(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "project_alpha-tg-test-{}-{name}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn accepted_media_edit_cleans_cache_after_account_generation_changes() {
        let dir = tree("accepted-media-edit");
        let cache = dir.join("cache");
        let media_file = cache.join("111/files/7_1.mp4");
        std::fs::create_dir_all(media_file.parent().unwrap()).unwrap();
        std::fs::write(&media_file, b"old attachment").unwrap();
        let tg = Accounts::new(dir.join("cfg"), dir.join("data"), cache);
        let lease = tg.message_cache.evict("111", 7, &[1]).unwrap();

        // Models a logout/account handoff while the accepted edit RPC was in
        // flight. The old-generation guard must not strand the obsolete bytes.
        tg.bump_lifecycle("111");
        tg.finish_message_media_edit("111", 7, 1, lease)
            .await
            .unwrap();

        assert!(!media_file.exists());
        drop(tg);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn notification_unread_waits_for_account_and_drops_old_window() {
        let dir = tree("notification-unread");
        let data = dir.join("data");
        let tg = Accounts::new(dir.join("cfg"), data.clone(), dir.join("cache"));
        seed_ready_account(&data, "111", 111);
        seed_ready_account(&data, "222", 222);
        let mut busy = tg.inner.lock().await;
        busy.active = "111".to_owned();
        let total = {
            let read = tg.publish_window_unread(7, Some("111"));
            tokio::pin!(read);
            tokio::select! {
                biased;
                _ = &mut read => panic!("must wait for the manager lock"),
                _ = tokio::task::yield_now() => (),
            }
            drop(busy);
            read.await.unwrap()
        };
        tg.inner.lock().await.active = "222".to_owned();
        assert_eq!(tg.publish_window_unread(7, Some("111")).await, None);
        assert_eq!(tg.publish_window_unread(u32::MAX, Some("222")).await, Some(u32::MAX));
        drop(tg);
        let _ = std::fs::remove_dir_all(dir);
        assert_eq!(total, 9, "a busy manager must not erase the other account's unread");
    }

    #[tokio::test]
    async fn notification_view_respects_selected_slot_during_adoption() {
        let dir = tree("notification-adopt");
        let data = dir.join("data");
        let tg = Accounts::new(dir.join("cfg"), data.clone(), dir.join("cache"));
        seed_ready_account(&data, "111", 111);
        let pending = account_dir(&data, "pending-1");
        std::fs::create_dir_all(&pending).unwrap();
        seed_auth_db(&pending);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "111");
            inner.active = "111".into();
        }
        let view = crate::updates::ActiveView::new(Some(7), Some(42)).with_secondary(Some(9));
        tg.set_active_chat_async(view, Some("111")).await;
        {
            let mut inner = tg.inner.lock().await;
            tg.pick_active(&mut inner);
            assert_eq!(*tg.desired_active_view.read(), view);
            tg.adopt(&mut inner, "111", Me { id: 111, name: "Jane".into(), ..Default::default() })
                .await
                .unwrap();
            assert_eq!(*tg.desired_active_view.read(), view);
            tg.ensure_account(&mut inner, "pending-1");
            inner.adding = Some("pending-1".into());
        }
        tg.adopt_pending(222, "Bob", None, None, None).await.unwrap();
        assert_eq!(tg.inner.lock().await.active, "222");
        let after = *tg.desired_active_view.read();
        drop(tg);
        let _ = std::fs::remove_dir_all(dir);
        assert_eq!(after, crate::updates::ActiveView::default());
    }

    #[tokio::test]
    async fn notification_view_does_not_cross_automatic_account_selection() {
        let dir = tree("notification-pick");
        let data = dir.join("data");
        let tg = Accounts::new(dir.join("cfg"), data.clone(), dir.join("cache"));
        seed_ready_account(&data, "222", 222);
        tg.inner.lock().await.active = "111".to_owned();
        let view = crate::updates::ActiveView::new(Some(7), None).with_secondary(Some(9));
        tg.set_active_chat_async(view, Some("111")).await;
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "222");
            inner.active.clear();
            tg.pick_active(&mut inner);
            assert_eq!(inner.active, "222");
        }
        let after = *tg.desired_active_view.read();
        drop(tg);
        let _ = std::fs::remove_dir_all(dir);
        assert_eq!(after, crate::updates::ActiveView::default());
    }

    #[tokio::test]
    async fn notification_view_rejects_old_account_before_clearing() {
        let dir = tree("notification-view");
        let tg = Accounts::new(dir.join("cfg"), dir.join("data"), dir.join("cache"));
        tg.inner.lock().await.active = "111".to_owned();
        let view = crate::updates::ActiveView::new(Some(7), None).with_secondary(Some(9));
        assert_eq!(tg.set_active_chat_async(view, Some("111")).await.as_deref(), Some("111"));
        assert_eq!(tg.set_active_chat_async(Default::default(), Some("222")).await, None);
        assert_eq!(*tg.desired_active_view.read(), view);
        tg.set_active_chat(None);
        assert_eq!(*tg.desired_active_view.read(), crate::updates::ActiveView::default());
        drop(tg);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Duplicate ids in one coalesced window are retries, not consumers:
    /// each waiter gets its own clone (the old `remove` handed the second
    /// one a spurious None), and an id the server did not return is None.
    #[tokio::test]
    async fn picture_batch_duplicates_each_get_their_own_clone() {
        let (tx1, rx1) = tokio::sync::oneshot::channel();
        let (tx2, rx2) = tokio::sync::oneshot::channel();
        let (tx3, rx3) = tokio::sync::oneshot::channel();
        let mut by_id = HashMap::new();
        by_id.insert(5, "picture");
        deliver_picture_batch(vec![(5, tx1), (5, tx2), (7, tx3)], Ok(by_id));
        assert_eq!(rx1.await.unwrap().unwrap(), Some("picture"));
        assert_eq!(rx2.await.unwrap().unwrap(), Some("picture"));
        assert_eq!(rx3.await.unwrap().unwrap(), None);
    }

    /// A failed fetch errors EVERY waiter with the same code — nobody is
    /// left hanging on a dropped sender.
    #[tokio::test]
    async fn picture_batch_failure_errors_every_waiter() {
        let (tx1, rx1) = tokio::sync::oneshot::channel();
        let (tx2, rx2) = tokio::sync::oneshot::channel();
        deliver_picture_batch::<&str>(
            vec![(1, tx1), (2, tx2)],
            Err(UiError::new("PEER_INVALID", "no such peer")),
        );
        for rx in [rx1, rx2] {
            let err = rx.await.unwrap().unwrap_err();
            assert_eq!(err.code, "PEER_INVALID");
            assert_eq!(err.message, "no such peer");
        }
    }

    /// Wave 4.1: ids in one coalesced window are deduplicated and chunked —
    /// `GetMessagesByIDs` caps at 100 ids, and duplicates (retries) must not
    /// spend extra ids or extra requests.
    #[test]
    fn coalesced_ids_are_deduped_and_chunked() {
        let unique: Vec<i32> = (0..250).collect();
        let chunks = unique_chunks(unique, MESSAGE_ID_CHUNK);
        assert_eq!(chunks.len(), 3, "250 ids need three requests");
        assert_eq!(chunks[0].len(), 100);
        assert_eq!(chunks[1].len(), 100);
        assert_eq!(chunks[2].len(), 50);
        assert_eq!(
            unique_chunks(vec![7, 7, 8, 7, 9], MESSAGE_ID_CHUNK),
            vec![vec![7, 8, 9]],
            "duplicates collapse to their first appearance"
        );
        assert!(
            unique_chunks(Vec::<i32>::new(), MESSAGE_ID_CHUNK).is_empty(),
            "an empty window costs no request"
        );
    }

    /// Two concurrent requests for one picture share ONE fetch; a different
    /// lifecycle generation gets its own (the account changed underneath).
    #[tokio::test]
    async fn media_flight_runs_one_fetch_per_key_and_generation() {
        async fn counted_work(
            runs: &std::sync::atomic::AtomicUsize,
        ) -> Result<String, UiError> {
            runs.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(30)).await;
            Ok("messages/1_2.jpg".to_owned())
        }

        let dir = tree("media-flight");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let runs = std::sync::atomic::AtomicUsize::new(0);
        let key = MediaKey::MessageImage {
            slot: "111".to_owned(),
            generation: 0,
            peer_id: 1,
            message_id: 2,
        };
        let (first, second) = tokio::join!(
            tg.media_flight(key.clone(), || counted_work(&runs)),
            tg.media_flight(key, || counted_work(&runs)),
        );
        assert_eq!(first.unwrap(), "messages/1_2.jpg");
        assert_eq!(second.unwrap(), "messages/1_2.jpg");
        assert_eq!(
            runs.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "one leader serves both callers"
        );
        let next = tg
            .media_flight(
                MediaKey::MessageImage {
                    slot: "111".to_owned(),
                    generation: 1,
                    peer_id: 1,
                    message_id: 2,
                },
                || counted_work(&runs),
            )
            .await;
        assert_eq!(next.unwrap(), "messages/1_2.jpg");
        assert_eq!(
            runs.load(std::sync::atomic::Ordering::SeqCst),
            2,
            "a new lifecycle generation never joins the old flight"
        );
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Wave 4.1 trap: two callers wait for one file and the SECOND (the closing
    /// fullscreen viewer) cancels. `cancel_download` withdraws the newest
    /// caller — the one that joined last and is closing — so the inline player
    /// that started the transfer still gets the file.
    #[tokio::test]
    async fn file_flight_withdraws_the_newest_caller_and_keeps_the_transfer() {
        let dir = tree("file-flight-newest-cancel");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));

        let mut first = tg.join_file_flight("111", 0, 7, 9);
        assert!(first.is_leader(), "the first caller leads the shared download");
        let second = tg.join_file_flight("111", 0, 7, 9);
        assert!(!second.is_leader(), "the second caller joins the same download");

        let shared = first.shared_cancel();
        let transfer = {
            let shared = Arc::clone(&shared);
            first.run_leader(|| async move {
                // A real transfer watches the shared token between chunks.
                tokio::select! {
                    biased;
                    () = shared.cancelled() => Err(crate::download::cancelled_error()),
                    _ = tokio::time::sleep(Duration::from_millis(60)) => {
                        Ok("files/7_9.mp4".to_owned())
                    }
                }
            })
        };
        let waiter = second.wait(|_| {});
        let canceller = async {
            tokio::time::sleep(Duration::from_millis(10)).await;
            assert!(tg.cancel_download("111", 7, 9), "one caller is withdrawn");
            tokio::time::sleep(Duration::from_millis(10)).await;
            assert!(
                !shared.is_cancelled(),
                "one caller left: the shared download must keep running"
            );
        };
        let (leader, follower, ()) = tokio::join!(transfer, waiter, canceller);
        assert_eq!(
            leader.unwrap(),
            "files/7_9.mp4",
            "the earlier inline caller keeps its download"
        );
        assert_eq!(
            follower.unwrap_err().code,
            "CANCELLED",
            "the newest caller (the closing viewer) is the one withdrawn"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The other half of the same rule: when the LAST caller leaves, the shared
    /// token is flipped and the transfer stops instead of running to completion.
    #[tokio::test]
    async fn file_flight_cancels_the_transfer_when_the_last_caller_leaves() {
        let dir = tree("file-flight-last-cancel");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));

        let mut only = tg.join_file_flight("222", 0, 3, 4);
        assert!(only.is_leader());
        let shared = only.shared_cancel();
        let transfer = {
            let shared = Arc::clone(&shared);
            only.run_leader(|| async move {
                tokio::select! {
                    biased;
                    () = shared.cancelled() => Err(crate::download::cancelled_error()),
                    _ = tokio::time::sleep(Duration::from_secs(5)) => {
                        Ok("files/3_4.mp4".to_owned())
                    }
                }
            })
        };
        let canceller = async {
            tokio::time::sleep(Duration::from_millis(10)).await;
            assert!(tg.cancel_download("222", 3, 4));
        };
        let (leader, ()) = tokio::join!(transfer, canceller);
        assert_eq!(leader.unwrap_err().code, "CANCELLED");
        assert!(
            shared.is_cancelled(),
            "the last caller leaving cancels the actual transfer"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The lifecycle generation is part of the key: a logout/switch can never
    /// make a new account wait on (or reuse) the old account's download.
    #[test]
    fn file_flights_do_not_cross_lifecycle_generations() {
        let dir = tree("file-flight-generation");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let old = tg.join_file_flight("111", 0, 1, 2);
        let new = tg.join_file_flight("111", 1, 1, 2);
        assert!(old.is_leader());
        assert!(
            new.is_leader(),
            "a new generation starts its own download"
        );
        // `tg` is declared first, so it outlives the FileCalls borrowed from it.
        drop((old, new));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A fresh request after the last caller left must NOT join the doomed,
    /// cancelled flight: it starts its own download (closing and reopening the
    /// viewer could otherwise inherit the old CANCELLED silently).
    #[test]
    fn a_cancelled_flight_is_not_joined_by_a_fresh_request() {
        let dir = tree("file-flight-reopen");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let first = tg.join_file_flight("111", 0, 5, 6);
        assert!(first.is_leader(), "the first caller leads");
        // Dropping the only call is the last interest leaving: the shared
        // token flips and the registry entry is evicted with it.
        drop(first);
        let again = tg.join_file_flight("111", 0, 5, 6);
        assert!(
            again.is_leader(),
            "a reopened file must start a fresh download, not join a cancelled one"
        );
        drop(again);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn file_viewer_cancels_only_its_channel_even_when_the_leader_leaves_first() {
        let dir = tree("file-viewer-reopen");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let inline = tg.register_file_viewer("111", 7, 9, 1).unwrap();
        let mut leader = tg.join_file_flight_with_token("111", 0, 7, 9, inline.token.clone());
        let shared = leader.shared_cancel();
        let internal = tg.join_file_flight("111", 0, 7, 9);
        for id in 2..=7 {
            let viewer = tg.register_file_viewer("111", 7, 9, id).unwrap();
            let call = tg.join_file_flight_with_token("111", 0, 7, 9, viewer.token.clone());
            assert!(!call.is_leader());
            assert!(tg.cancel_file_viewer("111", 7, 9, id));
            assert!(!tg.cancel_file_viewer("111", 7, 9, id));
            assert_eq!(call.wait(|_| {}).await.unwrap_err().code, "CANCELLED");
            assert!(!inline.token.is_cancelled());
        }
        assert_eq!(leader.flight.callers.lock().unwrap().len(), 2);
        assert!(tg.cancel_file_viewer("111", 7, 9, 1));
        let result = leader.run_leader(|| async {
            assert!(!shared.is_cancelled());
            Ok("saved.mp4".to_owned())
        }).await;
        assert_eq!(result.unwrap_err().code, "CANCELLED");
        assert_eq!(internal.wait(|_| {}).await.unwrap(), "saved.mp4");
        drop((inline, internal, leader));
        assert!(tg.file_viewers.lock().is_empty());
        assert!(tg.file_flights.lock().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn file_viewer_cancellation_checks_the_entire_identity_before_joining() {
        let dir = tree("file-viewer-identity");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let old = tg.register_file_viewer("111", 7, 9, 0).unwrap();
        let other = tg.register_file_viewer("222", 7, 9, 1).unwrap();
        assert!(tg.register_file_viewer("111", 7, 9, 0).is_err());
        assert!(!tg.cancel_file_viewer("222", 7, 9, 0));
        assert!(!tg.cancel_file_viewer("111", 8, 9, 0));
        assert!(!tg.cancel_file_viewer("111", 7, 8, 0));
        tg.bump_lifecycle("111");
        assert!(!tg.cancel_file_viewer("111", 7, 9, 0));
        assert!(!old.token.is_cancelled());
        tg.cancel_slot_downloads("111");
        assert!(old.token.is_cancelled());
        assert!(!other.token.is_cancelled());
        drop(old);
        let current = tg.register_file_viewer("111", 7, 9, 2).unwrap();
        assert!(!tg.cancel_file_viewer("111", 7, 9, 0));
        assert!(tg.cancel_file_viewer("111", 7, 9, 2));
        assert!(current.token.is_cancelled());
        drop((other, current));
        assert!(tg.file_viewers.lock().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn file_viewer_closed_while_waiting_for_handles_never_joins_the_transfer() {
        let dir = tree("file-viewer-early");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let inner = tg.inner.lock().await;
        let request = Box::pin(crate::chats::message_file_with_mode(&tg, Some("111"), 7, 9, true, Some(42), |_| {}));
        let cancel = async {
            assert!(tg.cancel_file_viewer("111", 7, 9, 42));
        };
        let (result, ()) = tokio::time::timeout(Duration::from_secs(2), async {
            tokio::join!(biased; request, cancel)
        })
        .await
        .expect("closing a viewer must not wait for account handles");
        assert_eq!(result.unwrap_err().code, "CANCELLED");
        assert!(tg.file_viewers.lock().is_empty());
        assert!(tg.file_flights.lock().unwrap().is_empty());
        drop(inner);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Two rapid `cancel_one()` calls before the newest caller's `abandon()`
    /// runs must withdraw the earlier active caller instead of cancelling the
    /// same token twice, and a third call must return `false`.
    #[test]
    fn file_flight_rapid_cancel_one_withdraws_earlier_active_caller() {
        let dir = tree("file-flight-rapid-cancel");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));

        let first = tg.join_file_flight("111", 0, 7, 9);
        let second = tg.join_file_flight("111", 0, 7, 9);
        assert!(!first.token.is_cancelled());
        assert!(!second.token.is_cancelled());

        assert!(tg.cancel_download("111", 7, 9), "first cancel withdraws newest caller");
        assert!(second.token.is_cancelled());
        assert!(!first.token.is_cancelled());

        assert!(tg.cancel_download("111", 7, 9), "second cancel withdraws earlier caller");
        assert!(first.token.is_cancelled());

        assert!(!tg.cancel_download("111", 7, 9), "third cancel finds no active callers");

        drop((first, second));
        let _ = std::fs::remove_dir_all(&dir);
    }


    /// Clearing the cache evicts re-fetchable media but never the preserved
    /// attachments of deleted messages — those cannot be downloaded again.
    #[test]
    fn clearing_the_cache_spares_preserved_media() {
        let dir = tree("clear-cache");
        let media = dir.join("media");
        std::fs::create_dir_all(media.join("files")).unwrap();
        std::fs::create_dir_all(media.join("deleted_media").join("7")).unwrap();
        std::fs::write(media.join("files").join("1_2.mp4"), b"video").unwrap();
        std::fs::create_dir_all(media.join("messages")).unwrap();
        std::fs::write(media.join("messages").join("1_2.jpg"), b"thumb").unwrap();
        std::fs::write(media.join("deleted_media").join("7").join("5.jpg"), b"kept").unwrap();

        let index = crate::media_cache::breakdown::CacheIndex::default();
        clear_cache_tree_checked(&media, &media, Some(&index), None);

        assert!(!media.join("files").join("1_2.mp4").exists());
        assert!(!media.join("messages").join("1_2.jpg").exists());
        assert_eq!(
            std::fs::read(media.join("deleted_media").join("7").join("5.jpg")).unwrap(),
            b"kept",
            "preserved anti-delete media survives the cache clear"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn dialog_row(id: i64, unread: i32, muted: bool) -> DialogRow {
        DialogRow {
            id,
            kind: "user".into(),
            title: format!("chat {id}"),
            last_text: "hi".into(),
            last_date: 100,
            last_outgoing: false,
            last_id: 1,
            last_sender_id: None,
            last_reply_to_id: None,
            last_reply_sender_id: None,
            unread,
            unread_mark: false,
            pinned: false,
            server_pinned: false,
            server_pin_order: 0,
            archived: false,
            photo_id: None,
            read_outbox: 0,
            read_inbox_max_id: 0,
            unread_reactions: 0,
            muted,
            mute_until: 0,
            contact: false,
            bot: false,
            presence: None,
            local_pin_order: 0,
        }
    }

    #[test]
    fn slot_validation_rejects_traversal() {
        for bad in ["../x", "a/b", "..\\x", "/abs", "C:\\x", "", "..", "a.b", "a b"] {
            assert!(validate_slot(bad).is_err(), "{bad:?} must be rejected");
        }
        for good in ["123", "pending-1", "0", "777_abc", "a-b"] {
            assert!(validate_slot(good).is_ok(), "{good:?} must be accepted");
        }
    }

    #[tokio::test]
    async fn failed_new_account_setup_keeps_the_original_account_and_pending_retries() {
        let dir = tree("add-settings-block");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let home = account_dir(&dir.join("data"), "111");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join("marker"), b"keep").unwrap();
        std::fs::create_dir_all(dir.join("config")).unwrap();
        std::fs::write(dir.join("config/settings.json"), b"not json").unwrap();
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "111");
            inner.active = "111".to_owned();
        }
        let pending = account_dir(&dir.join("data"), "pending-1");
        let failed = tg.accounts_add().await.err().unwrap();
        assert_eq!(failed.code, "SETTINGS_INVALID");
        let retained = tg.accounts_adding().await;
        let leftover = pending.exists();
        let leaked = {
            let mut inner = tg.inner.lock().await;
            let leaked = inner.accounts.contains_key("pending-1");
            assert_eq!(inner.active, "111");
            std::fs::create_dir_all(&pending).unwrap();
            std::fs::write(pending.join("marker"), b"pending").unwrap();
            tg.ensure_account(&mut inner, "pending-1");
            inner.adding = Some("pending-1".to_owned());
            leaked
        };
        // Retrying a login that already had a screen must preserve its state.
        assert_eq!(tg.accounts_add().await.err().unwrap().code, "SETTINGS_INVALID");
        assert!(tg.accounts_adding().await);
        assert_eq!(std::fs::read(pending.join("marker")).unwrap(), b"pending");
        assert_eq!(std::fs::read(home.join("marker")).unwrap(), b"keep");
        drop(tg);
        std::fs::remove_dir_all(dir).unwrap();
        assert!(!retained, "the initial failure left an invisible login in progress");
        assert!(!leftover, "new scratch slot was not released");
        assert!(!leaked, "new scratch slot was still registered");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn corrupt_settings_block_checkout_before_any_network_work() {
        let dir = tree("settings-block");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        // An existing account passes the syntax/membership checks and reaches
        // connection creation; the settings gate must stop it there.
        std::fs::create_dir_all(account_dir(&dir.join("data"), "111")).unwrap();
        std::fs::create_dir_all(dir.join("config")).unwrap();
        std::fs::write(dir.join("config").join("settings.json"), b"not json").unwrap();

        let err = match tg.handles_for("111").await {
            Ok(_) => panic!("corrupt settings must fail closed"),
            Err(err) => err,
        };
        assert_eq!(err.code, "SETTINGS_INVALID");

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An operation that started under Alice must be able to check out her
    /// connection even after Bob became active; her UI sink and self id ride
    /// with the same checkout instead of being read back from global state.
    #[tokio::test(flavor = "multi_thread")]
    async fn handles_for_uses_the_requested_slot_after_a_switch() {
        let dir = tree("handles-for");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        {
            let mut inner = tg.inner.lock().await;
            for (slot, id) in [("111", 111), ("222", 222)] {
                tg.ensure_account(&mut inner, slot);
                tg.connect(&mut inner, slot).await.unwrap().me = Some(Me {
                    id,
                    ..Default::default()
                });
            }
            inner.active = "222".to_owned();
        }

        let handles = tg.handles_for("111").await.unwrap();
        assert_eq!(handles.slot, "111");
        assert_eq!(handles.self_id, 111);
        let alice_ui = {
            let inner = tg.inner.lock().await;
            Arc::clone(&inner.accounts["111"].ui)
        };
        assert!(Arc::ptr_eq(&handles.ui, &alice_ui));
        assert_eq!(tg.handles().await.unwrap().slot, "222");
        assert_eq!(
            tg.handles_for("missing").await.err().map(|err| err.code).as_deref(),
            Some("NOT_AUTHORIZED")
        );

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn account_checkout_rejects_pending_and_mismatched_identity_slots() {
        let dir = tree("checkout-slot-identity");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "111");
            tg.connect(&mut inner, "111").await.unwrap().me = Some(Me {
                id: 222,
                ..Default::default()
            });
            tg.ensure_account(&mut inner, "pending-1");
            tg.connect(&mut inner, "pending-1").await.unwrap().me = Some(Me {
                id: 333,
                ..Default::default()
            });
            inner.active = "111".to_owned();
        }

        assert_eq!(
            tg.handles_for("pending-1").await.err().unwrap().code,
            "NOT_AUTHORIZED"
        );
        assert_eq!(
            tg.handles_for("111").await.err().unwrap().code,
            "ACCOUNT_ID_MISMATCH"
        );
        assert_eq!(
            tg.accounts_switch("pending-1").await.err().unwrap().code,
            "ACCOUNT_UNKNOWN"
        );
        assert_eq!(tg.inner.lock().await.active, "111");

        let mut inner = tg.inner.lock().await;
        tg.disconnect(&mut inner, "111").await;
        tg.disconnect(&mut inner, "pending-1").await;
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// N-02/N-11: a command that captured an explicit slot must keep addressing
    /// that account after another one became active. Ghost mode keeps mark_read
    /// fully local, the typing exception forces the pre-RPC peer lookup, and
    /// the media commands are served from seeded local state — so the whole
    /// check runs without a Telegram connection.
    #[tokio::test(flavor = "multi_thread")]
    async fn explicit_slot_commands_stay_on_their_account_after_a_switch() {
        let dir = tree("explicit-slot");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        {
            let mut inner = tg.inner.lock().await;
            for (slot, id) in [("111", 111), ("222", 222)] {
                tg.ensure_account(&mut inner, slot);
                tg.connect(&mut inner, slot).await.unwrap().me = Some(Me {
                    id,
                    ..Default::default()
                });
            }
            inner.active = "222".to_owned();
        }
        tg.settings.set("ghost_read", true).unwrap();
        tg.settings.set("ghost_typing", true).unwrap();
        let alice = tg.handles_for("111").await.unwrap();
        let bob = tg.handles_for("222").await.unwrap();

        // mark_read under ghost mode is a local-only write: it must land in
        // the explicit slot's database, never the active one's.
        crate::chats::mark_read(&tg, Some("111"), 7).await.unwrap();
        let ghost_read_marked = |db: &crate::store::Db| {
            crate::chats::with_db(db, |conn| {
                use rusqlite::OptionalExtension;
                conn.query_row("SELECT 1 FROM ghost_read_peers WHERE peer_id = 7", [], |_| Ok(()))
                    .optional()
                    .map(|found| found.is_some())
            })
            .unwrap()
        };
        assert!(ghost_read_marked(&alice.db), "the ghost read belongs to slot 111");
        assert!(!ghost_read_marked(&bob.db), "the active slot must not receive the mark");
        // Without a slot the command still follows the active account.
        crate::chats::mark_read(&tg, None, 7).await.unwrap();
        assert!(ghost_read_marked(&bob.db));

        // set_typing reads its per-chat exception from the checkout's database:
        // slot 111 excepts peer 7, so the gate lifts and the (offline) peer
        // lookup fails; slot 222 has no exception and swallows the call.
        crate::chats::with_db(&alice.db, |conn| {
            crate::store::chats::set_ghost_typing_exception(conn, 7, true)
        })
        .unwrap();
        let err = crate::actions::set_typing(&tg, Some("111"), 7, None)
            .await
            .expect_err("the exception lifts the gate into the peer lookup");
        assert_eq!(err.code, "PEER_UNKNOWN");
        crate::actions::set_typing(&tg, Some("222"), 7, None).await.unwrap();

        // message_image serves a cached picture from the explicit slot's tree.
        let picture = tg.cache_dir_for("111").join("messages").join("7_1.jpg");
        std::fs::create_dir_all(picture.parent().unwrap()).unwrap();
        std::fs::write(&picture, b"jpeg").unwrap();
        let path = crate::chats::message_image(&tg, Some("111"), 7, 1).await.unwrap();
        assert_eq!(path, picture.to_string_lossy());
        let err = crate::chats::message_image(&tg, Some("222"), 7, 1)
            .await
            .expect_err("slot 222 has no cached picture and no known peer");
        assert_eq!(err.code, "PEER_UNKNOWN");

        // deleted_media_path reads the preserved row from the explicit slot's DB.
        crate::chats::with_db(&alice.db, |conn| {
            conn.execute(
                "INSERT INTO messages(peer_id,id,sender_name,date,text,kind,outgoing,edited,image_w,image_h,file_name,file_size,playable,reactions,entities,duration,ephemeral,media_path) VALUES(7,2,'',0,'','photo',0,0,0,0,'x.jpg',1,1,'[]','[]',0,1,'C:/kept/x.jpg')",
                [],
            )
        })
        .unwrap();
        assert_eq!(
            crate::chats::deleted_media_path(&tg, Some("111"), 7, 2).await.unwrap(),
            "C:/kept/x.jpg"
        );
        let err = crate::chats::deleted_media_path(&tg, Some("222"), 7, 2)
            .await
            .expect_err("slot 222 never preserved this media");
        assert_eq!(err.code, "MEDIA_EMPTY");

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn message_details_export_and_technical_details_work_offline_and_inspect_cached_file() {
        let dir = tree("msg-details-offline");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "111");
            tg.connect(&mut inner, "111").await.unwrap().me = Some(Me {
                id: 111,
                ..Default::default()
            });
            inner.active = "111".to_owned();
        }
        let alice = tg.handles_for("111").await.unwrap();

        // Missing cache row returns Ok(None) for both export and technical details.
        assert_eq!(
            crate::chats::message_details_export(&tg, Some("111"), 7, 99)
                .await
                .unwrap(),
            None
        );
        assert_eq!(
            crate::chats::message_technical_details(&tg, Some("111"), 7, 99)
                .await
                .unwrap(),
            None
        );

        // Seed a cached round video row + cached mp4 file on disk.
        crate::chats::with_db(&alice.db, |conn| {
            conn.execute(
                "INSERT INTO messages(peer_id,id,sender_id,sender_name,date,text,kind,outgoing,edited,image_w,image_h,file_name,file_size,playable,reactions,entities,duration,ephemeral) VALUES(7,1,9007199254740993123,'Alice',1700000000,'secret','round',0,1,384,384,'round_1.mp4',0,1,'[]','[]',10,0)",
                [],
            )
        })
        .unwrap();
        let cached_mp4 = tg.cache_dir_for("111").join("files").join("7_1.mp4");
        std::fs::create_dir_all(cached_mp4.parent().unwrap()).unwrap();
        std::fs::write(&cached_mp4, b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2Lavf60.3.100\x00").unwrap();

        let export = crate::chats::message_details_export(&tg, Some("111"), 7, 1)
            .await
            .unwrap()
            .expect("cached row exports");
        assert_eq!(export.schema_version, 1);
        assert_eq!(export.peer_id, "7");
        assert_eq!(export.sender_id.as_deref(), Some("9007199254740993123"));

        // Offline peer -> still returns cached + local file inspection without downloading.
        let details = crate::chats::message_technical_details(&tg, Some("111"), 7, 1)
            .await
            .unwrap()
            .expect("cached row works offline");
        assert!(details.cached_file_available);
        assert_eq!(details.media_kind, "round");
        assert_eq!(details.encoder.as_deref(), Some("Lavf60.3.100"));
        assert!(details.size_bytes.is_some_and(|s| s > 0));
        assert_eq!(details.server_edited_at, None);

        // Ephemeral cached row must not expose cached_file_available or inspect disk file.
        crate::chats::with_db(&alice.db, |conn| {
            conn.execute(
                "INSERT INTO messages(peer_id,id,sender_id,sender_name,date,text,kind,outgoing,edited,image_w,image_h,file_name,file_size,playable,reactions,entities,duration,ephemeral) VALUES(7,2,9007199254740993123,'Alice',1700000001,'ttl','round',0,0,384,384,'round_2.mp4',0,1,'[]','[]',10,1)",
                [],
            )
        })
        .unwrap();
        let eph_mp4 = tg.cache_dir_for("111").join("files").join("7_2.mp4");
        std::fs::write(&eph_mp4, b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2Lavf60.3.100\x00").unwrap();
        let eph_details = crate::chats::message_technical_details(&tg, Some("111"), 7, 2)
            .await
            .unwrap()
            .expect("ephemeral cached row works offline");
        assert!(!eph_details.cached_file_available);
        assert_eq!(eph_details.encoder, None);

        // Pending slots must never be treated as registered even if in inner.accounts.
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "pending-1");
        }
        assert!(!tg.is_registered_slot("pending-1").unwrap());

        // Sleeping slot avatar check must not serve files while logging out.
        std::fs::create_dir_all(account_dir(&dir.join("data"), "222")).unwrap();
        let avatar_path = tg.cache_dir_for("222").join("avatars").join("7_999.jpg");
        std::fs::create_dir_all(avatar_path.parent().unwrap()).unwrap();
        std::fs::write(&avatar_path, b"jpg").unwrap();
        tg.mark_logging_out("222");
        let err = crate::chats::avatar(&tg, Some("222"), 7, "999")
            .await
            .expect_err("logging-out slot must not serve cached disk avatar");
        assert_eq!(err.code, "ACCOUNT_GONE");

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Album tokens are only unique inside one account. Draining Bob's token
    /// must neither consume nor overwrite Alice's upload with the same token.
    #[test]
    fn upload_tokens_are_scoped_to_their_slot() {
        let mut waiting = HashMap::new();
        waiting.insert(upload_key("111", "shared"), "alice");
        waiting.insert(upload_key("222", "shared"), "bob");

        assert_eq!(waiting.remove(&upload_key("222", "shared")), Some("bob"));
        assert_eq!(waiting.remove(&upload_key("222", "shared")), None);
        assert_eq!(waiting.remove(&upload_key("111", "shared")), Some("alice"));
    }

    /// Re-adopting an expired session refreshes the authorization from the
    /// scratch login but must NOT lose the existing tree's cached data.
    #[test]
    fn readopt_merge_refreshes_auth_and_keeps_data() {
        let root = tree("readopt");
        let existing = root.join("existing");
        let scratch = root.join("scratch");
        std::fs::create_dir_all(&existing).unwrap();
        std::fs::create_dir_all(&scratch).unwrap();
        {
            let db = store::open(existing.join(DB_FILE)).unwrap();
            let conn = db.lock().unwrap();
            conn.execute("INSERT INTO dc_option (dc_id, ipv4, ipv6, auth_key) VALUES (1, 'old', '', X'01')", []).unwrap();
            conn.execute("INSERT INTO peer_info (peer_id, hash, subtype) VALUES (1, 100, 0)", []).unwrap();
        }
        {
            let db = store::open(scratch.join(DB_FILE)).unwrap();
            let conn = db.lock().unwrap();
            conn.execute("INSERT INTO dc_option (dc_id, ipv4, ipv6, auth_key) VALUES (2, 'new', '', X'02')", []).unwrap();
            conn.execute("INSERT INTO peer_info (peer_id, hash, subtype) VALUES (2, 200, 0)", []).unwrap();
        }
        merge_session(&scratch, &existing).unwrap();
        let db = store::open(existing.join(DB_FILE)).unwrap();
        let conn = db.lock().unwrap();
        let ipv4: String = conn.query_row("SELECT ipv4 FROM dc_option WHERE dc_id = 2", [], |r| r.get(0)).unwrap();
        assert_eq!(ipv4, "new", "the authorization is refreshed from the scratch login");
        let stale: i64 = conn.query_row("SELECT COUNT(*) FROM dc_option WHERE dc_id = 1", [], |r| r.get(0)).unwrap();
        assert_eq!(stale, 0, "the expired authorization is replaced");
        let kept: i64 = conn.query_row("SELECT hash FROM peer_info WHERE peer_id = 1", [], |r| r.get(0)).unwrap();
        assert_eq!(kept, 100, "the existing peer cache survives");
        let added: i64 = conn.query_row("SELECT COUNT(*) FROM peer_info WHERE peer_id = 2", [], |r| r.get(0)).unwrap();
        assert_eq!(added, 1, "new peers are merged in");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A dialog list with one unread unmuted chat, one unread muted chat and
    /// one read chat, so the sums have something to miss.
    fn seed_dialogs(db: &Db) {
        let mut conn = db.lock().unwrap();
        cache::save_dialogs(
            &mut conn,
            0,
            &[
                dialog_row(1, 2, false),
                dialog_row(2, 5, true),
                dialog_row(3, 0, false),
            ],
            false,
        )
        .unwrap();
    }

    /// Talks to Telegram's production servers, so it only runs on request:
    /// `cargo test -- --ignored`.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs network access to Telegram"]
    async fn made_up_keys_are_refused_when_requesting_a_code() {
        let dir = std::env::temp_dir().join(format!("project_alpha-tg-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let telegram = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));

        telegram.test_net.lock().unwrap().allow_qr_network = true;
        assert!(matches!(telegram.state().await, Ok(UiState::NeedKeys)));

        let malformed = telegram.save_keys(1, "not-a-hash").await;
        assert_eq!(
            malformed.err().map(|err| err.code).as_deref(),
            Some("KEYS_INVALID")
        );

        // Well-formed keys are accepted locally; a fresh session is not authorized.
        let saved = telegram
            .save_keys(1, "0123456789abcdef0123456789abcdef")
            .await;
        assert!(matches!(saved, Ok(UiState::NeedPhone)), "save failed");

        // +999 is not an assigned country code, so no real phone is involved.
        let refused = telegram.request_code("+99966 2 0000").await;
        assert_eq!(
            refused.err().map(|err| err.code).as_deref(),
            Some("API_ID_INVALID")
        );

        // Changing keys erases the session and the saved keys.
        assert!(matches!(telegram.clear_keys().await, Ok(UiState::NeedKeys)));
        assert!(config::load_keys(&dir.join("config")).is_none());

        drop(telegram);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `accounts_add` → `pending-1` exists → an authorized session lands in
    /// it → `adopt_pending` renames it to `accounts/<id>` and writes
    /// `account.json`. The network part (get_me) is the caller's business;
    /// the rename itself must work fully offline.
    #[tokio::test(flavor = "multi_thread")]
    async fn adding_slot_lifecycle() {
        let dir = tree("lifecycle");
        let accounts = Accounts::new(
            dir.join("config"),
            dir.join("data"),
            dir.join("cache").join("media"),
        );

        // No saved keys, no accounts: the built-in defaults kick in, so the
        // add flow starts a QR login. Offline (this test) the token cannot be
        // exported, and the flow falls back to the phone screen instead.
        let first = accounts.accounts_add().await.unwrap();
        assert!(matches!(first, UiState::NeedPhone));
        assert!(account_dir(&dir.join("data"), "pending-1").is_dir());

        // A second add while one is in flight reuses the same pending slot.
        let second = accounts.accounts_add().await.unwrap();
        assert!(matches!(second, UiState::NeedPhone));
        assert!(!account_dir(&dir.join("data"), "pending-2").exists());

        // Simulate a finished login: a session with a home DC row (what
        // `is_authorized` looks at) sits in the pending database, and its
        // media cache has a file in it.
        let pending = account_dir(&dir.join("data"), "pending-1");
        let db = store::open(pending.join(DB_FILE)).unwrap();
        db.lock()
            .unwrap()
            .execute("INSERT INTO dc_home VALUES (2)", [])
            .unwrap();
        drop(db);
        let pending_media = media_dir(&dir.join("cache").join("media"), "pending-1");
        std::fs::create_dir_all(pending_media.join("avatars")).unwrap();
        std::fs::write(pending_media.join("avatars").join("1_2.jpg"), b"x").unwrap();

        accounts
            .adopt_pending(77, "Jane", Some("jane"), Some("+1555"), None)
            .await
            .unwrap();

        let home = account_dir(&dir.join("data"), "77");
        assert!(home.is_dir(), "pending-1 must be renamed to accounts/77");
        assert!(!pending.exists(), "the pending directory must be gone");
        let saved: serde_json::Value =
            serde_json::from_slice(&std::fs::read(home.join(ACCOUNT_FILE)).unwrap()).unwrap();
        assert_eq!(saved["id"], 77);
        assert_eq!(saved["name"], "Jane");
        assert_eq!(saved["username"], "jane");
        assert_eq!(saved["phone"], "+1555");
        // The media tree moves with the database.
        assert_eq!(
            std::fs::read(media_dir(&dir.join("cache").join("media"), "77").join("avatars").join("1_2.jpg")).unwrap(),
            b"x"
        );
        assert!(!pending_media.exists());

        // Cancelling an abandoned login wipes its directory.
        let third = accounts.accounts_add().await.unwrap();
        assert!(matches!(third, UiState::NeedPhone));
        assert!(account_dir(&dir.join("data"), "pending-1").is_dir());
        accounts.accounts_cancel_add().await.unwrap();
        assert!(!account_dir(&dir.join("data"), "pending-1").exists());

        drop(accounts);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A pre-multi-account install (a flat `project_alpha.db` and a flat media
    /// tree) moves under `accounts/<id>` on first start, keeping the session;
    /// a second run is a no-op.
    #[test]
    fn old_database_moves_into_accounts_and_keeps_the_session() {
        let dir = tree("legacy");
        let data = dir.join("data");
        let cache = dir.join("cache").join("media");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(&cache).unwrap();

        // The legacy database: a session with a home DC, plus the self peer
        // row (subtype bit 1) the migration reads the account id from.
        let db = store::open(data.join(DB_FILE)).unwrap();
        {
            let conn = db.lock().unwrap();
            conn.execute("INSERT INTO dc_home VALUES (4)", []).unwrap();
            conn.execute(
                "INSERT INTO peer_info (peer_id, hash, subtype) VALUES (777, NULL, 1)",
                [],
            )
            .unwrap();
        }
        drop(db);
        // A cached picture in the flat media tree.
        std::fs::create_dir_all(cache.join("messages")).unwrap();
        std::fs::write(cache.join("messages").join("1_2.jpg"), b"x").unwrap();

        let moved = migrate_legacy_layout(&data, &cache).unwrap();
        assert_eq!(moved, Some("777".to_owned()));

        let home = account_dir(&data, "777");
        assert!(home.join(DB_FILE).is_file(), "the database moved");
        assert!(!data.join(DB_FILE).exists(), "the legacy file is gone");
        // The session survives: the home DC the reader looks for is there.
        let db = store::open(home.join(DB_FILE)).unwrap();
        {
            let conn = db.lock().unwrap();
            let dc: i32 = conn
                .query_row("SELECT dc_id FROM dc_home LIMIT 1", [], |row| row.get(0))
                .unwrap();
            assert_eq!(dc, 4);
            let self_row: i64 = conn
                .query_row(
                    "SELECT peer_id FROM peer_info WHERE subtype & 1 LIMIT 1",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(self_row, 777);
        }
        drop(db);
        // The media tree moved under the account's slot.
        assert!(media_dir(&cache, "777").join("messages").join("1_2.jpg").is_file());
        assert!(!cache.join("messages").exists(), "the flat tree is gone");

        // A second run finds nothing to do.
        assert_eq!(migrate_legacy_layout(&data, &cache).unwrap(), None);

        drop(dir);
    }

    /// Two UiSinks with different account tags attached to one channel: the
    /// envelopes that come out must carry the account each sink was built
    /// with, so the window can tell whose chat the event belongs to.
    #[test]
    fn events_are_tagged_with_their_account() {
        // The real window end: a tauri Channel delivering serialized batches.
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<(String, serde_json::Value)>::new()));
        let channel = {
            let seen = std::sync::Arc::clone(&seen);
            tauri::ipc::Channel::<Vec<UiEventEnvelope>>::new(move |body| {
                if let tauri::ipc::InvokeResponseBody::Json(json) = body {
                    if let Ok(batch) = serde_json::from_str::<Vec<serde_json::Value>>(&json) {
                        for envelope in batch {
                            let account = envelope["account"].as_str().unwrap_or("").to_owned();
                            let event = envelope["event"].clone();
                            seen.lock().unwrap().push((account, event));
                        }
                    }
                }
                Ok(())
            })
        };
        let alice = UiSink::with_account("111", "Alice");
        let bob = UiSink::with_account("222", "Bob");

        // `subscribe` hands the one window channel to every account's sink.
        alice.attach(channel.clone());
        bob.attach(channel);
        alice.send(vec![UiEvent::Connection { online: true }]);
        bob.send(vec![UiEvent::Connection { online: false }]);

        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0].0, "111");
        assert_eq!(seen[0].1["type"], "connection");
        assert_eq!(seen[0].1["online"], true);
        assert_eq!(seen[1].0, "222");
        assert_eq!(seen[1].1["type"], "connection");
        assert_eq!(seen[1].1["online"], false);
    }

    /// A sink the window is not showing serializes nothing — the cache and
    /// notifications still ran (they happen before send).
    #[test]
    fn inactive_sinks_do_not_serialize_events() {
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<(String, serde_json::Value)>::new()));
        let channel = {
            let seen = std::sync::Arc::clone(&seen);
            tauri::ipc::Channel::<Vec<UiEventEnvelope>>::new(move |body| {
                if let tauri::ipc::InvokeResponseBody::Json(json) = body {
                    if let Ok(batch) = serde_json::from_str::<Vec<serde_json::Value>>(&json) {
                        for envelope in batch {
                            let account = envelope["account"].as_str().unwrap_or("").to_owned();
                            let event = envelope["event"].clone();
                            seen.lock().unwrap().push((account, event));
                        }
                    }
                }
                Ok(())
            })
        };
        let alice = UiSink::with_account("111", "Alice");
        let bob = UiSink::with_account("222", "Bob");
        alice.attach(channel.clone());
        bob.attach(channel);
        bob.set_window_active(false);
        alice.send(vec![UiEvent::Connection { online: true }]);
        bob.send(vec![UiEvent::Connection { online: false }]);
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1, "the inactive sink must not send");
        assert_eq!(seen[0].0, "111");
    }

    /// Unread for the tray is the sum over accounts of unread messages in
    /// unmuted dialogs; muted unread must not leak into the total.
    #[tokio::test(flavor = "multi_thread")]
    async fn unread_total_sums_accounts() {
        let dir = tree("unread");
        let accounts = Accounts::new(
            dir.join("config"),
            dir.join("data"),
            dir.join("cache").join("media"),
        );

        // Two account directories with seeded databases, never connected.
        for slot in ["111", "222"] {
            let home = account_dir(&dir.join("data"), slot);
            std::fs::create_dir_all(&home).unwrap();
            let db = store::open(home.join(DB_FILE)).unwrap();
            seed_dialogs(&db);
            write_account_file(
                &home,
                &AccountFile {
                    id: slot.parse().unwrap(),
                    name: format!("account {slot}"),
                    username: None,
                    phone: None,
                    photo_id: None,
                },
            )
            .unwrap();
        }

        let list = accounts.accounts_list();
        assert_eq!(list.len(), 2, "accounts_list must read both directories");
        assert_eq!(
            accounts.unread_total(),
            4,
            "2 unmuted per account, muted excluded"
        );
        let slots = accounts.known_slots();
        let snapshot = {
            let inner = accounts.inner.lock().await;
            accounts.prepare_unread_snapshot(&inner, &slots, false, false)
        };
        let (sum, _, mut counts) = evaluate_unread_snapshot_parts(&accounts.data_dir, snapshot);
        counts.sort();
        assert_eq!(sum, 4);
        assert_eq!(counts, vec![("111".to_string(), 2), ("222".to_string(), 2)]);
        for info in &list {
            assert_eq!(info.unread, 2, "per-account unread must skip muted dialogs");
            assert!(!info.online, "a never-connected account is offline");
        }

        drop(accounts);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---- account-lifecycle safety fixes (zone A) -------------------------

    /// Seeds a session database with a home DC and an auth key, so a session
    /// loaded from it reports `has_auth_key() == true`. The handle is dropped
    /// (closed) before returning, so a later connect/rename can reopen it.
    fn seed_auth_db(home: &Path) {
        let db = store::open(home.join(DB_FILE)).unwrap();
        let conn = db.lock().unwrap();
        conn.execute("INSERT INTO dc_home VALUES (2)", []).unwrap();
        conn.execute(
            "INSERT INTO dc_option (dc_id, ipv4, ipv6, auth_key) VALUES (2, '127.0.0.1:443', '[::1]:443', zeroblob(256))",
            [],
        )
        .unwrap();
    }

    /// Creates a directory link at `link` pointing to `target`: a junction on
    /// Windows (via `mklink /J`, no symlink privilege needed), a symlink on
    /// Unix. Returns false if the platform refuses, so a test can skip rather
    /// than fail spuriously on a locked-down runner.
    fn make_dir_link(link: &Path, target: &Path) -> bool {
        #[cfg(windows)]
        {
            let junction = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(link)
                .arg(target)
                .output();
            if matches!(&junction, Ok(out) if out.status.success()) {
                return true;
            }
            std::os::windows::fs::symlink_dir(target, link).is_ok()
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, link).is_ok()
        }
        #[cfg(not(any(windows, unix)))]
        {
            let _ = (link, target);
            false
        }
    }

    fn account_file(id: i64, name: &str) -> AccountFile {
        AccountFile {
            id,
            name: name.to_owned(),
            username: None,
            phone: None,
            photo_id: None,
        }
    }

    /// A-M13: clearing the cache unlinks a planted junction/symlink instead of
    /// descending into it — the external target's files must survive.
    #[test]
    fn clear_cache_never_follows_dir_links() {
        let dir = tree("cache-link");
        let external = dir.join("external");
        std::fs::create_dir_all(&external).unwrap();
        std::fs::write(external.join("sentinel.txt"), b"keep").unwrap();
        let media = dir.join("media");
        std::fs::create_dir_all(media.join("files")).unwrap();
        std::fs::write(media.join("files").join("1.jpg"), b"x").unwrap();
        std::fs::create_dir_all(media.join("deleted_media")).unwrap();
        std::fs::write(media.join("deleted_media").join("p.jpg"), b"kept").unwrap();
        let link = media.join("link");
        if !make_dir_link(&link, &external) {
            eprintln!("skipping: platform refused to create a directory link");
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }

        let index = crate::media_cache::breakdown::CacheIndex::default();
        clear_cache_tree_checked(&media, &media, Some(&index), None);

        assert_eq!(
            std::fs::read(external.join("sentinel.txt")).unwrap(),
            b"keep",
            "the external junction target must not be deleted"
        );
        assert!(!media.join("files").join("1.jpg").exists(), "regular media is evicted");
        assert!(!link.exists(), "the link itself is removed");
        assert_eq!(
            std::fs::read(media.join("deleted_media").join("p.jpg")).unwrap(),
            b"kept",
            "preserved anti-delete media still survives"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A-M13 / N1: dir_size neither follows links (no external bytes counted)
    /// nor recurses through a cyclic junction (no stack overflow).
    #[test]
    fn dir_size_ignores_links_and_cycles() {
        let dir = tree("size-link");
        let external = dir.join("external");
        std::fs::create_dir_all(&external).unwrap();
        std::fs::write(external.join("big.bin"), vec![0u8; 4096]).unwrap();
        let media = dir.join("media");
        std::fs::create_dir_all(media.join("sub")).unwrap();
        std::fs::write(media.join("sub").join("a.jpg"), b"12345").unwrap();
        let cycle = media.join("cycle");
        if !make_dir_link(&cycle, &media) {
            eprintln!("skipping: platform refused to create a directory link");
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }
        let ext_link = media.join("ext");
        let _ = make_dir_link(&ext_link, &external);

        assert_eq!(dir_size(&media), 5, "only real files counted; links skipped, cycle safe");

        let _ = std::fs::remove_file(&cycle).or_else(|_| std::fs::remove_dir(&cycle));
        let _ = std::fs::remove_file(&ext_link).or_else(|_| std::fs::remove_dir(&ext_link));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A-M13: erase_account_dir unlinks a top-level junction (Windows
    /// is_symlink() is false for junctions) instead of canonicalizing through
    /// it and failing closed — which used to block logout.
    #[test]
    fn erase_account_dir_unlinks_junction_without_following() {
        let dir = tree("erase-link");
        let root = dir.join("accounts");
        std::fs::create_dir_all(&root).unwrap();
        let external = dir.join("external");
        std::fs::create_dir_all(&external).unwrap();
        std::fs::write(external.join("sentinel.txt"), b"keep").unwrap();
        let link = root.join("111");
        if !make_dir_link(&link, &external) {
            eprintln!("skipping: platform refused to create a directory link");
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }

        erase_account_dir(&link, &root).unwrap();

        assert!(!link.exists(), "the junction is unlinked");
        assert_eq!(
            std::fs::read(external.join("sentinel.txt")).unwrap(),
            b"keep",
            "the external target survives the erase"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A-C1: sign_in ok → ready()'s fetch_me fails transiently (login already
    /// Idle) → the next state() must ADOPT under the real id, never return
    /// Ready from the pending slot (which left handles() on the old account).
    #[tokio::test(flavor = "multi_thread")]
    async fn ready_after_transient_get_me_failure_adopts_under_real_id() {
        let dir = tree("ready-adopt");
        let tg = Telegram::new(
            dir.join("config"),
            dir.join("data"),
            dir.join("cache").join("media"),
        );
        // The post-sign_in state: an authorized session sits in pending-1,
        // login is Idle, adding still points at it.
        let pending = account_dir(&dir.join("data"), "pending-1");
        std::fs::create_dir_all(&pending).unwrap();
        seed_auth_db(&pending);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "pending-1");
            inner.adding = Some("pending-1".to_owned());
        }
        {
            let mut net = tg.test_net.lock().unwrap();
            net.authorized = Some(true);
            net.me = Some(Me { id: 77, name: "Jane".into(), ..Default::default() });
            net.me_err = Some(UiError::new("NETWORK", "transient get_me failure"));
        }

        // First state(): fetch_me fails → a clean error, not Ready-from-pending.
        assert!(tg.state().await.is_err());
        {
            let inner = tg.inner.lock().await;
            assert_eq!(inner.adding.as_deref(), Some("pending-1"));
            assert!(inner.accounts.contains_key("pending-1"));
            assert!(!inner.accounts.contains_key("77"));
        }
        assert!(
            !pending.join(ACCOUNT_FILE).exists(),
            "no account.json may be written into the pending directory"
        );

        // Second state(): fetch_me recovers → adopted under id 77.
        tg.test_net.lock().unwrap().me_err = None;
        let state = tg.state().await.unwrap();
        assert!(matches!(&state, UiState::Ready { me } if me.id == 77));
        {
            let inner = tg.inner.lock().await;
            assert!(inner.adding.is_none());
            assert_eq!(inner.active, "77");
            assert!(inner.accounts.contains_key("77"));
            assert!(!inner.accounts.contains_key("pending-1"));
        }
        assert!(!pending.exists(), "the pending directory is renamed away");
        assert!(account_dir(&dir.join("data"), "77").join(ACCOUNT_FILE).is_file());
        // handles() now serves the adopted account, not a stale active slot.
        assert_eq!(tg.handles().await.unwrap().self_id, 77);

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A cached Ready identity is revalidated after the probe TTL, while a
    /// confirmed Telegram denial retires the identity and update connection.
    #[tokio::test(flavor = "multi_thread")]
    async fn expired_auth_probe_clears_ready_identity_after_terminal_denial() {
        let dir = tree("auth-probe-revoked");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache"));
        seed_ready_account(&data, "111", 111);
        {
            let mut inner = tg.inner.lock().await;
            inner.keys = config::ApiKeys::parse(9999, "0123456789abcdef0123456789abcdef");
            inner.active = "111".to_owned();
            tg.ensure_account(&mut inner, "111");
        }
        {
            let mut net = tg.test_net.lock().unwrap();
            net.authorized = Some(true);
            net.me = Some(Me { id: 111, name: "Alice".into(), ..Default::default() });
        }

        assert!(matches!(tg.state().await.unwrap(), UiState::Ready { me } if me.id == 111));
        assert_eq!(tg.test_net.lock().unwrap().authorized_calls, 1);

        // Calls inside the fresh interval reuse the successful identity.
        assert!(matches!(tg.state().await.unwrap(), UiState::Ready { me } if me.id == 111));
        assert_eq!(tg.test_net.lock().unwrap().authorized_calls, 1);

        // Model a later state read after the maximum stale-authorization
        // window. AUTH_KEY_UNREGISTERED is a terminal denial, not offline.
        {
            let mut inner = tg.inner.lock().await;
            inner.accounts.get_mut("111").unwrap().connection.as_mut().unwrap().auth_probe_at =
                Some(Instant::now() - AUTH_PROBE_TTL - Duration::from_secs(1));
        }
        tg.test_net.lock().unwrap().authorized_err =
            Some(UiError::new("AUTH_KEY_UNREGISTERED", "revoked"));
        let state = tg.state().await.unwrap();
        assert!(matches!(state, UiState::NeedPhone));
        assert_eq!(tg.test_net.lock().unwrap().authorized_calls, 2);
        {
            let inner = tg.inner.lock().await;
            let connection = inner.accounts["111"].connection.as_ref().unwrap();
            assert!(connection.me.is_none(), "a revoked session must not retain Ready identity");
            assert!(connection.update_task.is_none(), "a revoked session must stop live updates");
            assert!(connection.auth_probe_at.is_none());
        }

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A transient failure after the TTL must preserve an already-known
    /// identity, and the failed probe is throttled until its retry window.
    #[tokio::test(flavor = "multi_thread")]
    async fn expired_auth_probe_transient_error_preserves_ready_identity() {
        let dir = tree("auth-probe-offline");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache"));
        seed_ready_account(&data, "111", 111);
        {
            let mut inner = tg.inner.lock().await;
            inner.keys = config::ApiKeys::parse(9999, "0123456789abcdef0123456789abcdef");
            inner.active = "111".to_owned();
            tg.ensure_account(&mut inner, "111");
        }
        {
            let mut net = tg.test_net.lock().unwrap();
            net.authorized = Some(true);
            net.me = Some(Me { id: 111, name: "Alice".into(), ..Default::default() });
        }

        assert!(matches!(tg.state().await.unwrap(), UiState::Ready { me } if me.id == 111));
        {
            let mut inner = tg.inner.lock().await;
            inner.accounts.get_mut("111").unwrap().connection.as_mut().unwrap().auth_probe_at =
                Some(Instant::now() - AUTH_PROBE_TTL - Duration::from_secs(1));
        }
        tg.test_net.lock().unwrap().authorized_err =
            Some(UiError::new("NETWORK", "temporarily offline"));

        assert!(matches!(tg.state().await.unwrap(), UiState::Ready { me } if me.id == 111));
        assert_eq!(tg.test_net.lock().unwrap().authorized_calls, 2);
        // The UI may ask for state many times while offline; avoid repeated
        // RPC attempts until the backoff expires while retaining the identity.
        assert!(matches!(tg.state().await.unwrap(), UiState::Ready { me } if me.id == 111));
        assert_eq!(tg.test_net.lock().unwrap().authorized_calls, 2);
        {
            let inner = tg.inner.lock().await;
            let connection = inner.accounts["111"].connection.as_ref().unwrap();
            assert_eq!(connection.me.as_ref().map(|me| me.id), Some(111));
            assert!(connection.auth_probe_at.is_some());
        }

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A-C2: a switch whose is_authorized succeeds but get_me fails must leave
    /// inner.active (and the persisted choice) on the previous account, so the
    /// backend matches the UI's rollback; a later successful switch commits.
    #[tokio::test(flavor = "multi_thread")]
    async fn switch_get_me_failure_leaves_active_unchanged() {
        let dir = tree("switch-rollback");
        let tg = Telegram::new(
            dir.join("config"),
            dir.join("data"),
            dir.join("cache").join("media"),
        );
        for (slot, id) in [("111", 111i64), ("222", 222)] {
            let home = account_dir(&dir.join("data"), slot);
            std::fs::create_dir_all(&home).unwrap();
            seed_auth_db(&home);
            write_account_file(&home, &account_file(id, slot)).unwrap();
        }
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "111");
            tg.connect(&mut inner, "111").await.unwrap().me = Some(Me { id: 111, ..Default::default() });
            tg.ensure_account(&mut inner, "222");
            inner.active = "111".to_owned();
        }
        tg.settings.set_active_slot("111");
        {
            let mut net = tg.test_net.lock().unwrap();
            net.authorized = Some(true);
            net.me_err = Some(UiError::new("NETWORK", "get_me failed"));
        }

        assert!(tg.accounts_switch("222").await.is_err());
        {
            let inner = tg.inner.lock().await;
            assert_eq!(inner.active, "111", "backend stays on the previous account");
        }
        assert_eq!(tg.settings.active_slot().as_deref(), Some("111"));
        assert_eq!(tg.handles().await.unwrap().self_id, 111);

        // Recovery: get_me succeeds → the switch commits the target.
        tg.test_net.lock().unwrap().me = Some(Me { id: 222, ..Default::default() });
        tg.test_net.lock().unwrap().me_err = None;
        let state = tg.accounts_switch("222").await.unwrap();
        assert!(matches!(&state, UiState::Ready { me } if me.id == 222));
        {
            let inner = tg.inner.lock().await;
            assert_eq!(inner.active, "222");
        }
        assert_eq!(tg.settings.active_slot().as_deref(), Some("222"));

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A-C3: forget purges the per-slot queues (uploads, picture batches,
    /// offline packets, connect retries) and invalidates captured Handles, so
    /// a late download/upload gated on slot_is_current cannot recreate the tree.
    #[tokio::test(flavor = "multi_thread")]
    async fn forget_purges_slot_queues_and_invalidates_handles() {
        let dir = tree("forget-purge");
        let tg = Telegram::new(
            dir.join("config"),
            dir.join("data"),
            dir.join("cache").join("media"),
        );
        for slot in ["111", "222"] {
            let home = account_dir(&dir.join("data"), slot);
            std::fs::create_dir_all(&home).unwrap();
            write_account_file(&home, &account_file(slot.parse().unwrap(), slot)).unwrap();
        }
        {
            let mut inner = tg.inner.lock().await;
            for (slot, id) in [("111", 111i64), ("222", 222)] {
                tg.ensure_account(&mut inner, slot);
                tg.connect(&mut inner, slot).await.unwrap().me = Some(Me { id, ..Default::default() });
            }
            inner.active = "111".to_owned();
        }
        let handles111 = tg.handles_for("111").await.unwrap();
        let handles222 = tg.handles_for("222").await.unwrap();
        let gen_seq = handles111.generation;
        assert!(tg.slot_is_current("111", gen_seq));

        let uploaded = grammers_client::media::Uploaded::from_raw(
            tl::types::InputFile { id: 1, parts: 1, name: "f".into(), md5_checksum: String::new() }.into(),
        );
        tg.uploads.lock().unwrap().insert(upload_key("111", "t"), uploaded.clone());
        tg.uploads.lock().unwrap().insert(upload_key("222", "t"), uploaded);
        let gen222 = handles222.generation;
        tg.image_batches.lock().unwrap().insert(("111".to_owned(), gen_seq, 5i64), (handles111.clone(), Vec::new()));
        tg.image_batches.lock().unwrap().insert(("222".to_owned(), gen222, 5i64), (handles222.clone(), Vec::new()));
        tg.offline_pending.lock().unwrap().insert("111".to_owned(), Arc::new(std::sync::atomic::AtomicBool::new(true)));
        tg.offline_pending.lock().unwrap().insert("222".to_owned(), Arc::new(std::sync::atomic::AtomicBool::new(true)));
        tg.connect_retrying.lock().unwrap().insert("111".to_owned());
        // Release the local db clones so the erase can close the files.
        drop(handles111);
        drop(handles222);

        {
            let mut inner = tg.inner.lock().await;
            tg.forget_account(&mut inner, "111").await.unwrap();
        }

        assert!(!tg.slot_is_current("111", gen_seq), "captured handles are stale after forget");
        assert!(tg.uploads.lock().unwrap().get(&upload_key("111", "t")).is_none());
        assert!(tg.uploads.lock().unwrap().get(&upload_key("222", "t")).is_some());
        assert!(tg.image_batches.lock().unwrap().get(&("111".to_owned(), gen_seq, 5i64)).is_none());
        assert!(tg.image_batches.lock().unwrap().get(&("222".to_owned(), gen222, 5i64)).is_some());
        assert!(tg.offline_pending.lock().unwrap().get("111").is_none());
        assert!(tg.offline_pending.lock().unwrap().get("222").is_some());
        assert!(!tg.connect_retrying.lock().unwrap().contains("111"));
        assert!(!account_dir(&dir.join("data"), "111").exists());
        assert!(tg.handles_for("111").await.is_err(), "a forgotten account cannot be checked out");

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn panic_logout_keeps_hidden_slot_and_reports_settings_persist_failure() {
        let dir = tree("panic-settings-write-failure");
        let config = dir.join("config");
        let tg = Telegram::new(
            config.clone(),
            dir.join("data"),
            dir.join("cache").join("media"),
        );
        seed_ready_account(&dir.join("data"), "111", 111);
        tg.settings.toggle_spoiler_chat("111", 123, true).unwrap();
        tg.security.set_pin(None, "2468").unwrap();
        tg.security
            .set_hidden_config(vec!["111".into()], None, 60, true, false)
            .unwrap();
        tg.security.lock_hidden();

        let settings_path = config.join("settings.json");
        let backup_path = config.join("settings.json.backup");
        std::fs::rename(&settings_path, &backup_path).unwrap();
        std::fs::create_dir(&settings_path).unwrap();

        let result = {
            let mut inner = tg.inner.lock().await;
            tg.logout_locked(&mut inner, "111", true).await
        };
        assert!(result.is_err(), "a failed settings write must fail the wipe");
        assert!(
            !tg.known_slots().iter().any(|slot| slot == "111"),
            "the local account directory is erased even though settings persistence failed"
        );
        assert!(
            tg.security.is_slot_hidden_now("111"),
            "the hidden-slot marker must remain when the wipe is reported as failed"
        );
        assert_eq!(
            tg.settings.privacy_for("111").spoiler_chat_ids,
            vec![123],
            "failed persistence must leave the in-memory slot settings intact"
        );

        std::fs::remove_dir(&settings_path).unwrap();
        std::fs::rename(&backup_path, &settings_path).unwrap();
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A-C3: a re-add of the same id after logout gets a NEW lifecycle
    /// generation, so Handles captured before the logout stay stale forever.
    #[tokio::test(flavor = "multi_thread")]
    async fn readopt_after_logout_uses_a_new_generation() {
        let dir = tree("regen");
        let tg = Telegram::new(
            dir.join("config"),
            dir.join("data"),
            dir.join("cache").join("media"),
        );
        let home = account_dir(&dir.join("data"), "111");
        std::fs::create_dir_all(&home).unwrap();
        write_account_file(&home, &account_file(111, "Alice")).unwrap();
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "111");
            tg.connect(&mut inner, "111").await.unwrap().me = Some(Me { id: 111, ..Default::default() });
        }
        let old = tg.handles_for("111").await.unwrap();
        let old_gen = old.generation;
        drop(old);
        {
            let mut inner = tg.inner.lock().await;
            tg.forget_account(&mut inner, "111").await.unwrap();
        }
        assert!(!tg.slot_is_current("111", old_gen));

        std::fs::create_dir_all(&home).unwrap();
        write_account_file(&home, &account_file(111, "Alice")).unwrap();
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "111");
            tg.connect(&mut inner, "111").await.unwrap().me = Some(Me { id: 111, ..Default::default() });
        }
        let new = tg.handles_for("111").await.unwrap();
        assert_ne!(new.generation, old_gen);
        assert!(!tg.slot_is_current("111", old_gen), "old handles stay stale across the re-add");
        assert!(tg.slot_is_current("111", new.generation));
        drop(new);

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A-C3: on Windows an open cloned Db makes the erase fail; forget must
    /// keep the record (retryable) instead of removing it and leaving a zombie
    /// directory that known_slots relists. Once the handle closes, retry wins.
    #[cfg(windows)]
    #[tokio::test(flavor = "multi_thread")]
    async fn forget_keeps_record_when_erase_fails() {
        let dir = tree("forget-locked");
        let tg = Telegram::new(
            dir.join("config"),
            dir.join("data"),
            dir.join("cache").join("media"),
        );
        let home = account_dir(&dir.join("data"), "111");
        std::fs::create_dir_all(&home).unwrap();
        // An external open Db (an in-flight IPC clone) locks the file on Windows.
        let locked_db = store::open(home.join(DB_FILE)).unwrap();
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "111");
            inner.active = "111".to_owned();
        }
        {
            let mut inner = tg.inner.lock().await;
            let err = tg.forget_account(&mut inner, "111").await.unwrap_err();
            assert_eq!(err.code, "ERASE_FAILED");
            assert!(inner.accounts.contains_key("111"), "record kept so logout is retryable");
            assert_eq!(inner.active, "111");
        }
        assert!(home.exists(), "the directory survives a failed erase");

        drop(locked_db);
        {
            let mut inner = tg.inner.lock().await;
            tg.forget_account(&mut inner, "111").await.unwrap();
            assert!(!inner.accounts.contains_key("111"));
        }
        assert!(!home.exists());

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A-M1: connection_is_current tells the captured connection from a
    /// replacement (new sequence/session) or a removed record, so a stale
    /// connect_slot/supervisor never writes into or disconnects the new one.
    #[tokio::test(flavor = "multi_thread")]
    async fn connection_generation_guards_stale_writes() {
        let dir = tree("conn-gen");
        let tg = Telegram::new(
            dir.join("config"),
            dir.join("data"),
            dir.join("cache").join("media"),
        );
        let home = account_dir(&dir.join("data"), "111");
        std::fs::create_dir_all(&home).unwrap();
        let mut inner = tg.inner.lock().await;
        tg.ensure_account(&mut inner, "111");
        let (gen_seq, session) = {
            let connection = tg.connect(&mut inner, "111").await.unwrap();
            (connection.generation, Arc::clone(&connection.session))
        };
        assert!(tg.connection_is_current(&inner, "111", gen_seq, &session));
        assert!(!tg.connection_is_current(&inner, "111", gen_seq + 1, &session));
        assert!(!tg.connection_is_current(&inner, "missing", gen_seq, &session));

        tg.disconnect(&mut inner, "111").await;
        assert!(!tg.connection_is_current(&inner, "111", gen_seq, &session), "gone after disconnect");

        let (gen2, session2) = {
            let connection = tg.connect(&mut inner, "111").await.unwrap();
            (connection.generation, Arc::clone(&connection.session))
        };
        assert_ne!(gen2, gen_seq, "a rebuilt connection gets a new sequence");
        assert!(!tg.connection_is_current(&inner, "111", gen_seq, &session), "the old connection is not the replacement");
        assert!(tg.connection_is_current(&inner, "111", gen2, &session2));
        drop(inner);

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A-M9: the config write happens BEFORE the account erase. When the write
    /// fails (config_dir is a regular file), no account is touched.
    #[tokio::test(flavor = "multi_thread")]
    async fn save_keys_config_failure_does_not_erase_accounts() {
        let dir = tree("keys-order");
        let data = dir.join("data");
        let home = account_dir(&data, "111");
        std::fs::create_dir_all(&home).unwrap();
        seed_auth_db(&home);
        write_account_file(&home, &account_file(111, "Alice")).unwrap();
        // config_dir is a regular FILE: the config write cannot create its dir.
        let config = dir.join("config");
        std::fs::write(&config, b"block").unwrap();
        let tg = Telegram::new(config.clone(), data, dir.join("cache").join("media"));

        let res = tg.save_keys(9999, "0123456789abcdef0123456789abcdef").await;

        assert!(res.is_err(), "the config write fails first");
        assert!(home.exists(), "accounts are NOT erased before the config write succeeds");
        assert!(tg.known_slots().contains(&"111".to_owned()));
        assert_eq!(std::fs::read(&config).unwrap(), b"block", "the config is untouched");

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---- E1: multi-account lazy connect --------------------------------

    /// A signed-in account on disk (auth key + identity + cached dialogs),
    /// ready to be connected or swept without a network.
    fn seed_ready_account(data: &Path, slot: &str, id: i64) {
        let home = account_dir(data, slot);
        std::fs::create_dir_all(&home).unwrap();
        seed_auth_db(&home);
        write_account_file(&home, &account_file(id, slot)).unwrap();
        let db = store::open(home.join(DB_FILE)).unwrap();
        seed_dialogs(&db);
    }

    /// Startup fully connects ONLY the active account; the others stay lazy
    /// (no pool/update task) but keep their record and on-disk data.
    #[tokio::test(flavor = "multi_thread")]
    async fn startup_connects_only_the_active_account() {
        let dir = tree("e1-startup");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        seed_ready_account(&data, "111", 111);
        seed_ready_account(&data, "222", 222);
        tg.settings.set_active_slot("111");
        tg.settings.set("lazyAccounts", true).unwrap();
        {
            let mut net = tg.test_net.lock().unwrap();
            net.authorized = Some(true);
            net.me = Some(Me { id: 111, name: "Alice".into(), ..Default::default() });
        }

        tg.connect_all().await;

        let inner = tg.inner.lock().await;
        assert_eq!(inner.active, "111");
        assert!(inner.accounts["111"].connection.is_some(), "the active account is live");
        assert!(inner.accounts["222"].connection.is_none(), "an inactive account holds no connection");
        assert!(inner.lazy.contains("222"), "the inactive account is marked lazy");
        assert!(!inner.lazy.contains("111"));
        drop(inner);
        // The lazy account's data is untouched on disk.
        assert!(account_dir(&data, "222").join(DB_FILE).is_file());
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A lazy account's cached unread still reaches the tray total through the
    /// read-only sweep (no connection, no network).
    #[tokio::test(flavor = "multi_thread")]
    async fn lazy_account_unread_is_counted_by_the_sweep() {
        let dir = tree("e1-sweep");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        seed_ready_account(&data, "111", 111);
        seed_ready_account(&data, "222", 222);
        tg.settings.set_active_slot("111");
        tg.settings.set("lazyAccounts", true).unwrap();
        {
            let mut net = tg.test_net.lock().unwrap();
            net.authorized = Some(true);
            net.me = Some(Me { id: 111, name: "Alice".into(), ..Default::default() });
        }
        tg.connect_all().await;

        // 2 unmuted unread per account; muted excluded.
        assert_eq!(tg.unread_total(), 4, "the lazy account's unread is swept from SQLite");
        assert_eq!(tg.publish_window_unread(0, None).await.unwrap(), 2, "the tray's other-slots part counts the lazy account");
        let list = tg.accounts_list();
        let bob = list.iter().find(|a| a.slot == "222").unwrap();
        assert_eq!(bob.unread, 2);
        assert!(!bob.online, "a lazy account is offline");

        // recompute_unread (the periodic timer's call) sweeps the lazy account
        // into the tray total. Bypass the 1s throttle so the sweep really runs.
        crate::mem::UNREAD.store(0, std::sync::atomic::Ordering::Relaxed);
        {
            let mut inner = tg.inner.lock().await;
            inner.unread_checked = None;
        }
        tg.recompute_unread();
        assert_eq!(crate::mem::UNREAD.load(std::sync::atomic::Ordering::Relaxed), 4);

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Switching promotes the target (live connection, lazy flag cleared) and
    /// demotes the previous active to lazy WITHOUT erasing its data; switching
    /// back re-promotes it.
    #[tokio::test(flavor = "multi_thread")]
    async fn switch_promotes_target_and_demotes_previous() {
        let dir = tree("e1-switch");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        seed_ready_account(&data, "111", 111);
        seed_ready_account(&data, "222", 222);
        tg.settings.set_active_slot("111");
        tg.settings.set("lazyAccounts", true).unwrap();
        {
            let mut net = tg.test_net.lock().unwrap();
            net.authorized = Some(true);
            net.me = Some(Me { id: 111, name: "Alice".into(), ..Default::default() });
        }
        tg.connect_all().await;

        // Promote 222.
        tg.test_net.lock().unwrap().me = Some(Me { id: 222, name: "Bob".into(), ..Default::default() });
        let state = tg.accounts_switch("222").await.unwrap();
        assert!(matches!(&state, UiState::Ready { me } if me.id == 222));
        {
            let inner = tg.inner.lock().await;
            assert_eq!(inner.active, "222");
            assert!(inner.accounts["222"].connection.is_some(), "the target is live");
            assert!(!inner.lazy.contains("222"));
            assert!(inner.accounts["111"].connection.is_none(), "the previous active is demoted");
            assert!(inner.lazy.contains("111"));
        }
        // Demotion keeps the data and the unread total.
        assert!(account_dir(&data, "111").join(DB_FILE).is_file());
        assert_eq!(tg.unread_total(), 4);

        // Switch back: 111 re-promotes, 222 demotes.
        tg.test_net.lock().unwrap().me = Some(Me { id: 111, name: "Alice".into(), ..Default::default() });
        tg.accounts_switch("111").await.unwrap();
        {
            let inner = tg.inner.lock().await;
            assert_eq!(inner.active, "111");
            assert!(inner.accounts["111"].connection.is_some());
            assert!(!inner.lazy.contains("111"));
            assert!(inner.accounts["222"].connection.is_none());
            assert!(inner.lazy.contains("222"));
        }
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A lazy (inactive) account cannot be checked out for sending: it holds no
    /// connection, so an inactive account sends nothing. The active one checks
    /// out normally, and no half-connection is built for the lazy slot.
    #[tokio::test(flavor = "multi_thread")]
    async fn lazy_account_cannot_be_checked_out_to_send() {
        let dir = tree("e1-send");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        seed_ready_account(&data, "111", 111);
        seed_ready_account(&data, "222", 222);
        tg.settings.set_active_slot("111");
        tg.settings.set("lazyAccounts", true).unwrap();
        {
            let mut net = tg.test_net.lock().unwrap();
            net.authorized = Some(true);
            net.me = Some(Me { id: 111, name: "Alice".into(), ..Default::default() });
        }
        tg.connect_all().await;

        assert_eq!(tg.handles().await.unwrap().slot, "111", "the active account checks out");
        let err = tg.handles_for("222").await.err().unwrap();
        assert_eq!(err.code, "NOT_AUTHORIZED", "a lazy account cannot send");
        {
            let inner = tg.inner.lock().await;
            assert!(inner.accounts["222"].connection.is_none(), "no half-connection is built");
        }
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Fallback: an account whose auth cannot be verified (no auth key on disk)
    /// is connected fully at startup, exactly as before — never left lazy.
    #[tokio::test(flavor = "multi_thread")]
    async fn account_without_auth_falls_back_to_full_connect() {
        let dir = tree("e1-fallback");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        seed_ready_account(&data, "111", 111);
        // 222 has an identity file but NO auth key (a never-finished login).
        let home222 = account_dir(&data, "222");
        std::fs::create_dir_all(&home222).unwrap();
        write_account_file(&home222, &account_file(222, "222")).unwrap();
        {
            let db = store::open(home222.join(DB_FILE)).unwrap();
            let conn = db.lock().unwrap();
            conn.execute("INSERT INTO dc_home VALUES (2)", []).unwrap();
            conn.execute(
                "INSERT INTO dc_option (dc_id, ipv4, ipv6, auth_key) VALUES (2, '127.0.0.1:443', '', NULL)",
                [],
            )
            .unwrap();
        }
        tg.settings.set_active_slot("111");
        tg.settings.set("lazyAccounts", true).unwrap();
        {
            let mut net = tg.test_net.lock().unwrap();
            net.authorized = Some(true);
            net.me = Some(Me { id: 111, name: "Alice".into(), ..Default::default() });
        }

        tg.connect_all().await;

        let inner = tg.inner.lock().await;
        assert!(inner.accounts["111"].connection.is_some());
        assert!(!inner.lazy.contains("222"), "an unverifiable account is not left lazy");
        // A never-finished login has no auth key, so it cannot hold a live
        // connection; the fallback is the *attempt* (not-lazy), not a session.
        assert!(inner.accounts.contains_key("222"), "the record is kept for retry");
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---- E1 hardening: opt-in, active-never-lazy, hygiene, race ------------

    /// Item 1 — default (lazyAccounts OFF): startup connects EVERY account
    /// fully (the pre-E1 headline). Both resolve from cached identity via the
    /// offline override, hold a live update task, and none is marked lazy.
    #[tokio::test(flavor = "multi_thread")]
    async fn startup_connects_all_accounts_by_default() {
        let dir = tree("e1-default-off");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        seed_ready_account(&data, "111", 111);
        seed_ready_account(&data, "222", 222);
        tg.settings.set_active_slot("111");
        // No lazyAccounts toggle: the default (false) must connect all fully.
        tg.test_net.lock().unwrap().offline = true;

        tg.connect_all().await;

        let inner = tg.inner.lock().await;
        assert_eq!(inner.active, "111");
        assert!(inner.lazy.is_empty(), "default off: no account is lazy");
        for slot in ["111", "222"] {
            let connection = inner.accounts[slot]
                .connection
                .as_ref()
                .unwrap_or_else(|| panic!("{slot} must be fully connected by default"));
            assert!(connection.me.is_some(), "{slot} resolves its identity");
            assert!(connection.update_task.is_some(), "{slot} runs a live update task");
        }
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Item 5 — startup-race RAM leak: a connect_slot racing a switch commits a
    /// NON-active account. With lazyAccounts ON the commit re-check demotes it
    /// (drops the live connection, keeps identity/data) instead of leaving it
    /// fully live.
    #[tokio::test(flavor = "multi_thread")]
    async fn connect_slot_demotes_non_active_account_when_lazy() {
        let dir = tree("e1-race-demote");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        seed_ready_account(&data, "111", 111);
        seed_ready_account(&data, "222", 222);
        tg.settings.set("lazyAccounts", true).unwrap();
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "111");
            tg.ensure_account(&mut inner, "222");
            inner.active = "111".to_owned();
        }
        {
            let mut net = tg.test_net.lock().unwrap();
            net.authorized = Some(true);
            net.me = Some(Me { id: 222, name: "Bob".into(), ..Default::default() });
        }

        // 222 is neither active nor (yet) lazy: a racing connect for it.
        tg.connect_slot("222").await;

        let inner = tg.inner.lock().await;
        assert_eq!(inner.active, "111", "the active account is untouched");
        assert!(inner.accounts["222"].connection.is_none(), "the non-active connect is demoted");
        assert!(inner.lazy.contains("222"), "the racing account ends lazy, not live");
        drop(inner);
        // Identity/data survive for the unread sweep.
        assert!(account_dir(&data, "222").join(ACCOUNT_FILE).is_file());
        assert!(account_dir(&data, "222").join(DB_FILE).is_file());
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Item 1/5 — default (lazyAccounts OFF): a non-active account's connect
    /// commits fully live (pre-E1), never demoted — every account keeps ringing.
    #[tokio::test(flavor = "multi_thread")]
    async fn connect_slot_keeps_non_active_live_by_default() {
        let dir = tree("e1-default-nonactive");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        seed_ready_account(&data, "111", 111);
        seed_ready_account(&data, "222", 222);
        // lazyAccounts stays at its default (false).
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "111");
            tg.ensure_account(&mut inner, "222");
            inner.active = "111".to_owned();
        }
        {
            let mut net = tg.test_net.lock().unwrap();
            net.authorized = Some(true);
            net.me = Some(Me { id: 222, name: "Bob".into(), ..Default::default() });
        }

        tg.connect_slot("222").await;

        let inner = tg.inner.lock().await;
        assert!(!inner.lazy.contains("222"), "default off: never lazy");
        let connection = inner.accounts["222"].connection.as_ref().expect("non-active stays live");
        assert!(connection.me.is_some());
        assert!(connection.update_task.is_some(), "a non-active account still runs updates by default");
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Item 2 — active-never-lazy: pick_active clears the lazy flag of the slot
    /// it chooses, so a newly-active account (e.g. after the previous active was
    /// forgotten) is reconnectable instead of refusing checkout.
    #[tokio::test(flavor = "multi_thread")]
    async fn pick_active_clears_the_lazy_flag() {
        let dir = tree("e1-pick-active");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        seed_ready_account(&data, "111", 111);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "111");
            inner.lazy.insert("111".to_owned());
            inner.active = String::new();
        }
        let mut inner = tg.inner.lock().await;
        tg.pick_active(&mut inner);
        assert_eq!(inner.active, "111");
        assert!(!inner.lazy.contains("111"), "the chosen active slot is never lazy");
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Items 2/3 — adopting a finished login clears the lazy flag of both the
    /// scratch slot and the final slot (a re-login over a previously demoted
    /// account), so the adopted active account checks out.
    #[tokio::test(flavor = "multi_thread")]
    async fn adopt_clears_lazy_flags() {
        let dir = tree("e1-adopt-lazy");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        let pending = account_dir(&data, "pending-1");
        std::fs::create_dir_all(&pending).unwrap();
        seed_auth_db(&pending);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "pending-1");
            inner.adding = Some("pending-1".to_owned());
            // The final id was a demoted account earlier; the scratch is lazy too.
            inner.lazy.insert("77".to_owned());
            inner.lazy.insert("pending-1".to_owned());
        }
        tg.adopt_pending(77, "Jane", Some("jane"), Some("+1555"), None)
            .await
            .unwrap();
        let inner = tg.inner.lock().await;
        assert_eq!(inner.active, "77");
        assert!(!inner.lazy.contains("77"), "the adopted active account is not lazy");
        assert!(!inner.lazy.contains("pending-1"), "the scratch slot's flag is gone");
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Item 3 — forgetting a lazy account removes its lazy flag (a later re-add
    /// of the same id must not inherit a stale lazy mark).
    #[tokio::test(flavor = "multi_thread")]
    async fn forget_account_clears_the_lazy_flag() {
        let dir = tree("e1-forget-lazy");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        seed_ready_account(&data, "111", 111);
        seed_ready_account(&data, "222", 222);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "111");
            tg.ensure_account(&mut inner, "222");
            inner.active = "111".to_owned();
            inner.lazy.insert("222".to_owned());
        }
        {
            let mut inner = tg.inner.lock().await;
            tg.forget_account(&mut inner, "222").await.unwrap();
        }
        let inner = tg.inner.lock().await;
        assert!(!inner.accounts.contains_key("222"));
        assert!(!inner.lazy.contains("222"), "a forgotten slot leaves no lazy flag");
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Item 3 — forget_all_accounts clears the whole lazy set.
    #[tokio::test(flavor = "multi_thread")]
    async fn forget_all_accounts_clears_lazy() {
        let dir = tree("e1-forget-all-lazy");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        seed_ready_account(&data, "111", 111);
        seed_ready_account(&data, "222", 222);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "111");
            tg.ensure_account(&mut inner, "222");
            inner.active = "111".to_owned();
            inner.lazy.insert("111".to_owned());
            inner.lazy.insert("222".to_owned());
        }
        {
            let mut inner = tg.inner.lock().await;
            tg.forget_all_accounts(&mut inner).await.unwrap();
        }
        let inner = tg.inner.lock().await;
        assert!(inner.accounts.is_empty());
        assert!(inner.lazy.is_empty(), "forget_all clears every lazy flag");
        assert!(inner.active.is_empty());
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// B3: logging out a LAZY account (no live connection) must still attempt a
    /// remote sign-out — through a temporary connection built from the on-disk
    /// auth key — BEFORE the local erase, not skip revocation entirely.
    #[tokio::test(flavor = "multi_thread")]
    async fn lazy_logout_attempts_remote_revoke_before_erase() {
        let dir = tree("b3-lazy-revoke");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        seed_ready_account(&data, "111", 111);
        seed_ready_account(&data, "222", 222);
        tg.settings.set_active_slot("111");
        tg.settings.set("lazyAccounts", true).unwrap();
        {
            let mut net = tg.test_net.lock().unwrap();
            net.authorized = Some(true);
            net.me = Some(Me { id: 111, name: "Alice".into(), ..Default::default() });
        }
        tg.connect_all().await;
        // 222 is lazy: no live connection to revoke through.
        {
            let inner = tg.inner.lock().await;
            assert!(inner.accounts["222"].connection.is_none());
            assert!(inner.lazy.contains("222"));
        }

        tg.accounts_logout("222").await.unwrap();

        let attempts = tg.test_net.lock().unwrap().sign_out_attempts.clone();
        assert!(
            attempts.iter().any(|(slot, dir_present)| slot == "222" && *dir_present),
            "a remote sign-out for the lazy slot must be attempted while its directory still exists: {attempts:?}"
        );
        assert!(!account_dir(&data, "222").exists(), "the local erase still happens");
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// B3: a failed best-effort revoke (offline / revoked key) is logged but
    /// never traps the account — the local erase proceeds regardless.
    #[tokio::test(flavor = "multi_thread")]
    async fn lazy_logout_erases_even_when_revoke_fails() {
        let dir = tree("b3-lazy-revoke-fail");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        seed_ready_account(&data, "111", 111);
        seed_ready_account(&data, "222", 222);
        tg.settings.set_active_slot("111");
        tg.settings.set("lazyAccounts", true).unwrap();
        {
            let mut net = tg.test_net.lock().unwrap();
            net.authorized = Some(true);
            net.me = Some(Me { id: 111, name: "Alice".into(), ..Default::default() });
        }
        tg.connect_all().await;
        tg.test_net.lock().unwrap().sign_out_err = Some(UiError::new("NETWORK", "offline (test)"));

        tg.accounts_logout("222").await.unwrap();

        let attempts = tg.test_net.lock().unwrap().sign_out_attempts.clone();
        assert!(
            attempts.iter().any(|(slot, _)| slot == "222"),
            "the revoke must be attempted even though it will fail: {attempts:?}"
        );
        assert!(!account_dir(&data, "222").exists(), "local erase proceeds despite the revoke failure");
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// B7: checkpoint_caches must actually checkpoint the WAL. The old read-only
    /// open made `wal_checkpoint` a silent no-op, so the -wal sidecar grew without
    /// bound. A write connection (no CREATE) backfills the frames and, being the
    /// last connection, its close removes the WAL.
    #[test]
    fn checkpoint_caches_shrinks_the_wal() {
        let dir = tree("b7-wal");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        let home = account_dir(&data, "111");
        std::fs::create_dir_all(&home).unwrap();
        let db_path = home.join(DB_FILE);
        let wal_path = {
            let mut name = db_path.clone().into_os_string();
            name.push("-wal");
            std::path::PathBuf::from(name)
        };
        // Grow a WAL, then leave it on disk with NO open connection (a hot WAL,
        // as after a crash): copy it aside, close the writer (which checkpoints
        // and deletes it), then restore the copy.
        let wal_bytes = {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE blobby(x);").unwrap();
            conn.execute("INSERT INTO blobby VALUES (zeroblob(1000000))", []).unwrap();
            let bytes = std::fs::read(&wal_path).unwrap();
            assert!(!bytes.is_empty(), "the write must produce a WAL");
            bytes
        };
        std::fs::write(&wal_path, &wal_bytes).unwrap();
        let before = std::fs::metadata(&wal_path).unwrap().len();
        assert!(before > 0, "a WAL must be present before the checkpoint");

        tg.checkpoint_caches();

        let after = std::fs::metadata(&wal_path).map(|m| m.len()).unwrap_or(0);
        assert!(
            after < before,
            "the WAL must shrink after a real checkpoint: before={before} after={after}"
        );
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// RAM wave 1: PRAGMA shrink_memory is valid on any connection (including
    /// :memory:), and the lock-free pass over the account databases never
    /// panics — an empty data dir, a slot without a database, and a live
    /// database are all handled best-effort.
    #[test]
    fn shrink_memory_pass_is_best_effort() {
        let mem = rusqlite::Connection::open_in_memory().unwrap();
        mem.execute_batch("PRAGMA shrink_memory").unwrap();

        let dir = tree("ram-shrink");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        // No accounts at all: a no-op, not an error.
        tg.shrink_memory();
        // A slot directory without a database is skipped, never created.
        std::fs::create_dir_all(account_dir(&data, "111")).unwrap();
        tg.shrink_memory();
        assert!(!account_dir(&data, "111").join(DB_FILE).exists());
        // A real database survives the pass and stays writable.
        let home = account_dir(&data, "222");
        std::fs::create_dir_all(&home).unwrap();
        let db = store::open(home.join(DB_FILE)).unwrap();
        tg.shrink_memory();
        db.lock()
            .unwrap()
            .execute("INSERT INTO dc_home VALUES (2)", [])
            .unwrap();
        drop(db);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// RAM wave 1 (live pass): shrink_live_caches must trim the LIVE accounts'
    /// own connections — the maintenance passes only shrink their short-lived
    /// ones. Two live accounts plus one connection-less (lazy) slot: the pass
    /// clones the Db handles out of the manager lock, releases it, and every
    /// live database stays writable afterwards.
    #[tokio::test(flavor = "multi_thread")]
    async fn shrink_live_caches_trims_live_connections_and_spares_lazy() {
        let dir = tree("ram-live-shrink");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        let live_dbs: Vec<Db> = {
            let mut inner = tg.inner.lock().await;
            for (slot, id) in [("111", 111i64), ("222", 222i64)] {
                tg.ensure_account(&mut inner, slot);
                tg.connect(&mut inner, slot).await.unwrap().me = Some(Me {
                    id,
                    ..Default::default()
                });
            }
            // A lazy slot: an account entry with NO live connection.
            tg.ensure_account(&mut inner, "333");
            inner
                .accounts
                .values()
                .filter_map(|a| a.connection.as_ref().map(|c| c.db.clone()))
                .collect()
        };
        assert_eq!(live_dbs.len(), 2, "only the two live accounts hold a Db");
        // Put a page into each live cache so the shrink has something to do.
        for db in &live_dbs {
            db.lock()
                .unwrap()
                .execute("INSERT INTO dc_home (dc_id) VALUES (1)", [])
                .unwrap();
        }

        tg.shrink_live_caches().await;

        // The manager lock was released: a plain checkout still works, and
        // both live databases accept writes after the shrink.
        assert_eq!(tg.handles_for("111").await.unwrap().slot, "111");
        for (i, db) in live_dbs.iter().enumerate() {
            db.lock()
                .unwrap()
                .execute("INSERT INTO dc_home (dc_id) VALUES (?1)", [2 + i as i64])
                .unwrap();
        }
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn storage_peer_cleanup_spares_pending_jobs_and_local_pins_without_cached_messages() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        conn.execute_batch(
            "INSERT INTO peer_info VALUES (101, 1, NULL), (102, 2, NULL), (103, 3, NULL);
             INSERT INTO outgoing_queue (peer_id, random_ids, payload, next_try)
             VALUES (101, '[78]', '{}', 0);
             INSERT INTO local_message_pins (peer_id, message_id, pinned_at) VALUES (102, 7, 1);",
        )
        .unwrap();

        assert_eq!(prune_unused_peer_info(&conn).unwrap(), 1);
        let peers: Vec<i64> = conn
            .prepare("SELECT peer_id FROM peer_info ORDER BY peer_id")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(peers, vec![101, 102]);
        conn.execute_batch("DELETE FROM outgoing_queue; DELETE FROM local_message_pins;").unwrap();
        assert_eq!(prune_unused_peer_info(&conn).unwrap(), 2);
    }

    /// RAM wave 1: peer_info cleanup is conservative — the self peer, a peer
    /// with a cached dialog and a peer with cached messages all survive; only a
    /// peer nothing references is dropped (a NULL subtype is kept too).
    #[test]
    fn peer_info_cleanup_spares_self_dialogs_and_messages() {
        let dir = tree("ram-peer-prune");
        let home = dir.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let db = store::open(home.join(DB_FILE)).unwrap();
        let mut conn = db.lock().unwrap();
        conn.execute_batch(
            "INSERT INTO peer_info VALUES (100, 1, 1);    -- self (USER_SELF bit)
             INSERT INTO peer_info VALUES (200, 2, 0);    -- has a dialog
             INSERT INTO peer_info VALUES (300, 3, 0);    -- has messages as peer_id
             INSERT INTO peer_info VALUES (350, 35, 2);   -- bot sender in messages.sender_id
             INSERT INTO peer_info VALUES (360, 36, 8);   -- in local_channels
             INSERT INTO peer_info VALUES (400, 4, 0);    -- orphan: nothing references it
             INSERT INTO peer_info VALUES (500, 5, NULL); -- orphan regular user (NULL subtype): pruned",
        )
        .unwrap();
        cache::save_dialogs(&mut conn, 0, &[dialog_row(200, 0, false)], false).unwrap();
        conn.execute(
            "INSERT INTO local_channels (peer_id, access_hash, username, title, added_at)
             VALUES (360, 36, 'chan', 'Chan', 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages (peer_id, id, sender_id, sender_name, date, text, kind, outgoing,
                 edited, image_w, image_h, file_name, file_size, playable, reactions,
                 entities, duration, ephemeral)
             VALUES (300, 1, 350, '', 0, 'hi', 'text', 0, 0, 0, 0, '', 0, 0, '[]', '[]', 0, 0)",
            [],
        )
        .unwrap();

        let removed = prune_unused_peer_info(&conn).unwrap();
        assert_eq!(removed, 2, "both orphan peers (0 and NULL subtype) go");
        let mut kept: Vec<i64> = conn
            .prepare("SELECT peer_id FROM peer_info ORDER BY peer_id")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .map(|row| row.unwrap())
            .collect();
        kept.sort_unstable();
        assert_eq!(kept, vec![100, 200, 300, 350, 360]);
        drop(conn);
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// RAM wave 1: the short-lived maintenance handle carries the same 4 MiB
    /// WAL bound as the live connections, and a missing database is skipped
    /// (never created).
    #[test]
    fn maintenance_conn_sets_the_wal_bound_and_skips_missing_files() {
        let dir = tree("ram-maintenance-conn");
        let home = dir.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let path = home.join(DB_FILE);
        drop(store::open(&path).unwrap());

        let conn = maintenance_conn(&path).expect("an existing database opens");
        let limit: i64 = conn
            .pragma_query_value(None, "journal_size_limit", |row| row.get(0))
            .unwrap();
        assert_eq!(limit, 4 * 1024 * 1024, "the maintenance WAL bound matches the live one");
        drop(conn);

        let missing = home.join("missing.db");
        assert!(maintenance_conn(&missing).is_none());
        assert!(!missing.exists(), "the maintenance pass never creates a database");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// B9: a truncated/corrupt account.json must not silently erase the slot from
    /// the drawer. accounts_list falls back to a recovered identity (the slot is
    /// the user id) so the account stays visible and can be logged out / repaired.
    #[test]
    fn corrupt_account_file_keeps_the_slot_visible() {
        let dir = tree("b9-corrupt-account");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        let home = account_dir(&data, "222");
        std::fs::create_dir_all(&home).unwrap();
        seed_auth_db(&home);
        // A half-written account.json (crash mid-write): truncated JSON.
        std::fs::write(home.join(ACCOUNT_FILE), br#"{"id":222,"name":"Bo"#).unwrap();

        let list = tg.accounts_list();
        let bob = list.iter().find(|a| a.slot == "222");
        assert!(
            bob.is_some(),
            "a corrupt account.json must not silently drop the slot ({} accounts listed)",
            list.len()
        );
        assert_eq!(bob.unwrap().user_id, 222);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// B9: when account.json is corrupt the recovered identity comes from the
    /// session's self peer (peer_info), even for a slot whose name is not numeric.
    #[test]
    fn corrupt_account_file_recovers_self_id_from_peer_info() {
        let dir = tree("b9-peer-info");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        let home = account_dir(&data, "legacy");
        std::fs::create_dir_all(&home).unwrap();
        seed_auth_db(&home);
        {
            let db = store::open(home.join(DB_FILE)).unwrap();
            let conn = db.lock().unwrap();
            // subtype bit 1 = USER_SELF (see store::session); a non-self user too.
            conn.execute("INSERT INTO peer_info (peer_id, hash, subtype) VALUES (222, NULL, 1)", []).unwrap();
            conn.execute("INSERT INTO peer_info (peer_id, hash, subtype) VALUES (333, NULL, 2)", []).unwrap();
        }
        std::fs::write(home.join(ACCOUNT_FILE), b"{corrupt").unwrap();

        let list = tg.accounts_list();
        let recovered = list.iter().find(|a| a.slot == "legacy");
        assert!(
            recovered.is_some(),
            "the slot must stay visible ({} accounts listed)",
            list.len()
        );
        assert_eq!(
            recovered.unwrap().user_id,
            222,
            "the self id must be recovered from peer_info, not the non-numeric slot name"
        );
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// B2: a proxy change must rebuild a MID-LOGIN connection (no identity yet)
    /// with the new proxy, preserving the login step. The old code skipped
    /// mid-login accounts and `connect` reused the old pool, so the login kept
    /// dialing the OLD proxy — enabling a proxy must route the login through it.
    #[tokio::test(flavor = "multi_thread")]
    async fn reconnect_rebuilds_mid_login_connection_with_new_proxy() {
        let dir = tree("b2-mid-login-proxy");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        tg.settings.set_proxy_url("127.0.0.1:9050").unwrap();
        let (old_gen, old_proxy) = {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "0");
            let conn = tg.connect(&mut inner, "0").await.unwrap();
            conn.me = None; // mid-login: no identity yet
            let generation = conn.generation;
            let proxy = conn.proxy_url.clone();
            tg.ensure_account(&mut inner, "0").login = Login::Phone;
            (generation, proxy)
        };
        assert_eq!(old_proxy.as_deref(), Some("socks5://127.0.0.1:9050"));

        tg.settings.set_proxy_url("10.0.0.2:1080").unwrap();
        tg.reconnect_all().await;

        let inner = tg.inner.lock().await;
        let account = inner.accounts.get("0").expect("the account survives the rebuild");
        let conn = account
            .connection
            .as_ref()
            .expect("a mid-login connection is rebuilt, not dropped");
        assert_ne!(conn.generation, old_gen, "the pool must be rebuilt (new generation)");
        assert_eq!(
            conn.proxy_url.as_deref(),
            Some("socks5://10.0.0.2:1080"),
            "the rebuilt pool must dial the NEW proxy"
        );
        assert!(conn.me.is_none(), "still mid-login: no identity");
        assert!(matches!(account.login, Login::Phone), "the login step is preserved");
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A1: a QR login on the old proxy must not keep polling through it after
    /// the user changes the proxy. The pool is rebuilt through the new proxy
    /// and the login drops to Idle so the next state() re-exports a fresh QR.
    #[tokio::test(flavor = "multi_thread")]
    async fn reconnect_cancels_qr_login_and_rebuilds_with_new_proxy() {
        let dir = tree("a1-qr-proxy");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        tg.settings.set_proxy_url("127.0.0.1:9050").unwrap();
        let old_gen = {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "0");
            let conn = tg.connect(&mut inner, "0").await.unwrap();
            conn.me = None; // mid-login
            let generation = conn.generation;
            tg.ensure_account(&mut inner, "0").login = Login::Qr {
                svg: "<svg/>".into(),
                scanned: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
                expires: 0,
            };
            generation
        };

        tg.settings.set_proxy_url("10.0.0.2:1080").unwrap();
        tg.reconnect_all().await;

        let inner = tg.inner.lock().await;
        let account = inner.accounts.get("0").expect("the account survives the rebuild");
        let conn = account
            .connection
            .as_ref()
            .expect("the QR pool is rebuilt, not left on the old proxy");
        assert_ne!(conn.generation, old_gen, "the pool must be rebuilt (new generation)");
        assert_eq!(
            conn.proxy_url.as_deref(),
            Some("socks5://10.0.0.2:1080"),
            "the rebuilt pool must dial the NEW proxy"
        );
        assert!(
            matches!(account.login, Login::Idle),
            "the QR is retired so the next state() exports a fresh token"
        );
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A2: a proxy change must not rebuild a slot whose logout/revoke is in
    /// flight — the rebuild would kill the temporary revoke connection and
    /// leave the server session alive while the local data is erased.
    #[tokio::test(flavor = "multi_thread")]
    async fn reconnect_skips_a_slot_whose_logout_is_in_flight() {
        let dir = tree("a2-logout-guard");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        tg.settings.set_proxy_url("127.0.0.1:9050").unwrap();
        let old_gen = {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "77");
            let conn = tg.connect(&mut inner, "77").await.unwrap();
            conn.me = None;
            tg.mark_logging_out("77");
            conn.generation
        };
        tg.settings.set_proxy_url("10.0.0.2:1080").unwrap();
        tg.reconnect_all().await;
        {
            let inner = tg.inner.lock().await;
            let conn = inner.accounts.get("77").unwrap().connection.as_ref().unwrap();
            assert_eq!(conn.generation, old_gen, "a logout-in-flight slot must not be rebuilt");
            assert_eq!(
                conn.proxy_url.as_deref(),
                Some("socks5://127.0.0.1:9050"),
                "the revoke connection keeps its proxy until the logout finishes"
            );
        }
        {
            let _inner = tg.inner.lock().await;
            tg.clear_logging_out("77");
        }
        tg.reconnect_all().await;
        let inner = tg.inner.lock().await;
        let conn = inner.accounts.get("77").unwrap().connection.as_ref().unwrap();
        assert_ne!(conn.generation, old_gen, "after the logout the slot reconnects on the new proxy");
        assert_eq!(conn.proxy_url.as_deref(), Some("socks5://10.0.0.2:1080"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn route_sync_leaves_logout_alone_without_spinning() {
        let dir = tree("route-sync-logout");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        let old_gen = {
            let mut inner = tg.inner.lock().await;
            let conn = tg.connect(&mut inner, "77").await.unwrap();
            conn.route_sig = "old-route".into();
            tg.mark_logging_out("77");
            conn.generation
        };

        let changed = tokio::time::timeout(Duration::from_secs(1), tg.sync_route_if_drifted())
            .await
            .expect("a slot reserved by logout must not keep route sync busy");
        assert!(!changed);
        {
            let mut inner = tg.inner.lock().await;
            assert_eq!(inner.accounts["77"].connection.as_ref().unwrap().generation, old_gen);
            let other = tg.connect(&mut inner, "88").await.unwrap();
            other.route_sig = "another-old-route".into();
        }
        assert!(tokio::time::timeout(Duration::from_secs(3), tg.sync_route_if_drifted())
            .await
            .expect("eligible slots should reconnect even during another slot's logout"));
        {
            let inner = tg.inner.lock().await;
            assert_eq!(inner.accounts["77"].connection.as_ref().unwrap().generation, old_gen);
            assert_eq!(inner.accounts["88"].connection.as_ref().unwrap().route_sig,
                tg.net.current_route_signature(&tg.settings.get()));
            tg.clear_logging_out("77");
        }
        assert!(tg.sync_route_if_drifted().await);
        assert!(!tg.sync_route_if_drifted().await);
        let mut inner = tg.inner.lock().await;
        assert_ne!(inner.accounts["77"].connection.as_ref().unwrap().generation, old_gen);
        tg.disconnect(&mut inner, "77").await;
        tg.disconnect(&mut inner, "88").await;
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn subscription_refresh_ignores_measurements_and_label_changes() {
        let mut settings = crate::settings::AppSettings {
            proxy_enabled: true,
            active_proxy_id: Some("list:proxy".into()),
            proxies: vec![crate::net::proxy_store::ProxyEntry {
                id: "list:proxy".into(),
                host: "proxy.invalid".into(),
                port: 9050,
                last_ping_ms: Some(120),
                last_checked_at: Some(50),
                ..Default::default()
            }],
            ..Default::default()
        };
        let net = crate::net::NetManager::new();
        let before = net.current_route_signature(&settings);
        settings.proxies[0].last_ping_ms = None;
        settings.proxies[0].last_checked_at = None;
        settings.proxies[0].label = "New title".into();
        assert_eq!(net.current_route_signature(&settings), before);
        settings.proxies[0].port += 1;
        assert_ne!(net.current_route_signature(&settings), before);
        settings.proxy_enabled = false;
        let direct = net.current_route_signature(&settings);
        settings.proxies[0].port += 1;
        assert_eq!(net.current_route_signature(&settings), direct);
        settings.active_proxy_id = None;
        settings.media_proxy_id = Some("list:proxy".into());
        assert_eq!(net.current_route_signature(&settings), direct);
        settings.media_route_mode = "proxy".into();
        let media = net.current_route_signature(&settings);
        settings.proxies[0].port += 1;
        assert_ne!(net.current_route_signature(&settings), media);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn late_lazy_disable_does_not_wake_an_account_after_reenable() {
        let dir = tree("lazy-out-of-order");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        tg.settings.set("lazyAccounts", true).unwrap();
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "77");
            inner.active = "88".into();
            inner.lazy.insert("77".into());
        }
        // A stale IPC resumes after the newer "on" value has already committed.
        tg.apply_lazy_accounts_setting(false).await;
        let inner = tg.inner.lock().await;
        assert!(inner.lazy.contains("77"));
        assert!(inner.accounts["77"].connection.is_none());
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn chat_activity_uses_only_the_active_account_and_checks_privacy_before_reading() {
        let dir = tree("chat-activity-privacy");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        drop(tg.test_seed_connected_slot("77", 77).await);
        drop(tg.test_seed_connected_slot("88", 88).await);
        tg.inner.lock().await.active = "77".into();
        let read = |slot| crate::chat_activity::load(&tg, slot, 42, None);
        assert!(read("77").await.unwrap().is_empty());
        assert!(read("88").await.is_err());
        assert!(read("99").await.is_err());
        tg.inner.lock().await.active = "88".into();
        assert!(read("77").await.is_err());
        assert!(read("88").await.unwrap().is_empty());
        tg.settings.set("hideBlockedMessages", true).unwrap();
        assert_eq!(read("88").await.unwrap_err().code, "BLOCK_LIST_NOT_READY");
        tg.settings.set("streamerMode", true).unwrap();
        assert_eq!(read("88").await.unwrap_err().code, "ACTIVITY_UNAVAILABLE");
        let mut inner = tg.inner.lock().await;
        tg.disconnect(&mut inner, "77").await;
        tg.disconnect(&mut inner, "88").await;
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn switching_into_a_logging_out_account_preserves_the_active_slot() {
        let dir = tree("switch-during-logout");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache"));
        drop(tg.test_seed_connected_slot("77", 77).await);
        drop(tg.test_seed_connected_slot("88", 88).await);
        tg.inner.lock().await.active = "77".into();
        tg.settings.set_active_slot("77");
        tg.mark_logging_out("88");
        assert!(tg.accounts_switch("88").await.is_err());
        assert_eq!(tg.inner.lock().await.active, "77");
        assert_eq!(tg.settings.active_slot().as_deref(), Some("77"));
        tg.clear_logging_out("88");
        assert!(matches!(tg.accounts_switch("88").await, Ok(UiState::Ready { me }) if me.id == 88));
        let mut inner = tg.inner.lock().await;
        tg.disconnect(&mut inner, "77").await;
        tg.disconnect(&mut inner, "88").await;
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn route_change_resumes_interrupted_startup_and_failed_connections() {
        let dir = tree("route-resume-startup");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache"));
        tg.test_net.lock().unwrap().offline = true;
        // The first slot's identity probe is in flight. The second one could
        // not even create a sender pool under the old network settings.
        for (slot, id) in [("77", 77), ("88", 88), ("99", 99)] {
            seed_ready_account(&data, slot, id);
        }
        let old_generation = {
            let mut inner = tg.inner.lock().await;
            inner.active = "77".into();
            tg.ensure_account(&mut inner, "88");
            tg.ensure_account(&mut inner, "99");
            inner.lazy.insert("99".into());
            let conn = tg.connect(&mut inner, "77").await.unwrap();
            assert!(conn.session.has_auth_key() && conn.me.is_none());
            conn.generation
        };
        tg.reconnect_all().await;
        let mut inner = tg.inner.lock().await;
        for (slot, id) in [("77", 77), ("88", 88)] {
            let conn = inner.accounts[slot].connection.as_ref().expect("pool must recover");
            assert_eq!(conn.me.as_ref().map(|me| me.id), Some(id));
            assert_ne!(conn.generation, old_generation);
            assert!(conn.update_task.is_some(), "restored account must receive updates");
        }
        assert!(inner.lazy.contains("99") && inner.accounts["99"].connection.is_none());
        tg.disconnect(&mut inner, "77").await;
        tg.disconnect(&mut inner, "88").await;
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A1 follow-up: if the QR scan was already confirmed before the proxy
    /// change, the rebuilt connection must keep the scanned flag so the next
    /// state() finishes Ready instead of asking for a second scan.
    #[tokio::test(flavor = "multi_thread")]
    async fn reconnect_keeps_a_completed_qr_scan_after_proxy_change() {
        let dir = tree("a1-qr-scanned");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        tg.settings.set_proxy_url("127.0.0.1:9050").unwrap();
        let scanned = Arc::new(std::sync::atomic::AtomicBool::new(true));
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "0");
            let conn = tg.connect(&mut inner, "0").await.unwrap();
            conn.me = None;
            tg.ensure_account(&mut inner, "0").login = Login::Qr {
                svg: "<svg/>".into(),
                scanned: Arc::clone(&scanned),
                expires: 0,
            };
        }

        tg.settings.set_proxy_url("10.0.0.2:1080").unwrap();
        tg.reconnect_all().await;

        let inner = tg.inner.lock().await;
        let account = inner.accounts.get("0").unwrap();
        match &account.login {
            Login::Qr { scanned: kept, .. } => {
                assert!(
                    kept.load(std::sync::atomic::Ordering::Relaxed),
                    "the completed scan must survive the proxy rebuild"
                );
            }
            _ => panic!("expected the scanned QR login to be kept"),
        }
        let conn = account.connection.as_ref().expect("the pool is rebuilt");
        assert_eq!(conn.proxy_url.as_deref(), Some("socks5://10.0.0.2:1080"));
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn reconnect_preserves_ready_identity_when_offline() {
        let dir = tree("reconnect-ready-offline");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        let home = account_dir(&data, "77");
        std::fs::create_dir_all(&home).unwrap();
        seed_auth_db(&home);
        write_account_file(&home, &account_file(77, "77")).unwrap();
        {
            let mut inner = tg.inner.lock().await;
            inner.active = "77".to_owned();
            tg.ensure_account(&mut inner, "77");
            tg.connect(&mut inner, "77").await.unwrap().me = Some(Me {
                id: 77,
                name: "Jane".into(),
                ..Default::default()
            });
        }
        {
            let mut net = tg.test_net.lock().unwrap();
            net.offline = true;
        }
        tg.settings.set_tg_ws_proxy(true, "").unwrap();
        tg.reconnect_all().await;

        let handles = tg
            .handles_for("77")
            .await
            .expect("ready account must stay authorized during offline/proxy reconnect");
        assert_eq!(handles.self_id, 77);
        let inner = tg.inner.lock().await;
        let conn = inner.accounts.get("77").unwrap().connection.as_ref().unwrap();
        assert!(conn.update_task.is_some());
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A minimal `account.Password` for the QR password-probe seam. The SRP
    /// fields are placeholders: these tests exercise the screen transition, not
    /// `check_password`'s crypto (which needs real server parameters).
    fn test_password_token(hint: Option<&str>) -> PasswordToken {
        PasswordToken::new(tl::types::account::Password {
            has_recovery: false,
            has_secure_values: false,
            has_password: true,
            current_algo: Some(tl::enums::PasswordKdfAlgo::Unknown),
            srp_b: None,
            srp_id: None,
            hint: hint.map(str::to_owned),
            email_unconfirmed_pattern: None,
            new_algo: tl::enums::PasswordKdfAlgo::Unknown,
            new_secure_algo: tl::enums::SecurePasswordKdfAlgo::Unknown,
            secure_random: Vec::new(),
            pending_reset_date: None,
            login_email_pattern: None,
        })
    }

    /// The user's headline bug: scanning a QR for an account with 2FA must ask
    /// for the cloud password (like Telegram), not hang on the QR or bounce to
    /// the phone form. The poller confirms the scan via SESSION_PASSWORD_NEEDED;
    /// `finish_qr_login` then fetches the password parameters.
    #[tokio::test(flavor = "multi_thread")]
    async fn qr_scan_with_2fa_asks_for_cloud_password() {
        let dir = tree("qr-2fa");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache").join("media"));
        let home = account_dir(&dir.join("data"), "0");
        std::fs::create_dir_all(&home).unwrap();
        seed_auth_db(&home);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "0");
            inner.active = "0".to_owned();
            inner.accounts.get_mut("0").unwrap().login = Login::Qr {
                svg: "<svg/>".into(),
                scanned: Arc::new(std::sync::atomic::AtomicBool::new(true)),
                expires: 0,
            };
        }
        tg.test_net.lock().unwrap().password = Some(Some(test_password_token(Some("cloud hint"))));

        let state = tg.state().await.unwrap();
        assert!(matches!(&state, UiState::NeedPassword { hint } if hint.as_deref() == Some("cloud hint")));
        {
            let inner = tg.inner.lock().await;
            assert!(matches!(inner.accounts.get("0").unwrap().login, Login::PasswordNeeded(_)));
        }
        // A second check stays on the password screen — no QR re-export.
        let state2 = tg.state().await.unwrap();
        assert!(matches!(state2, UiState::NeedPassword { .. }));
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A QR scan of an account WITHOUT 2FA finishes straight to Ready (the
    /// password probe returns None), adopting the scratch slot under its id.
    #[tokio::test(flavor = "multi_thread")]
    async fn qr_scan_without_2fa_finishes_ready() {
        let dir = tree("qr-ready");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache").join("media"));
        let home = account_dir(&dir.join("data"), "0");
        std::fs::create_dir_all(&home).unwrap();
        seed_auth_db(&home);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "0");
            inner.active = "0".to_owned();
            inner.accounts.get_mut("0").unwrap().login = Login::Qr {
                svg: "<svg/>".into(),
                scanned: Arc::new(std::sync::atomic::AtomicBool::new(true)),
                expires: 0,
            };
        }
        {
            let mut net = tg.test_net.lock().unwrap();
            net.password = Some(None);
            net.authorized = Some(true);
            net.me = Some(Me { id: 88, name: "QR User".into(), ..Default::default() });
        }
        let state = tg.state().await.unwrap();
        assert!(matches!(&state, UiState::Ready { me } if me.id == 88));
        let inner = tg.inner.lock().await;
        assert_eq!(inner.active, "88");
        assert!(inner.accounts.contains_key("88"));
        assert!(!inner.accounts.contains_key("0"));
        // The ready shortcut hands over the identity and starts exactly one
        // update task on the rebuilt pool (no redundant probe/get_me).
        let conn = inner.accounts.get("88").unwrap().connection.as_ref().unwrap();
        assert!(conn.me.as_ref().is_some_and(|me| me.id == 88));
        assert!(conn.update_task.is_some());
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A transient password-probe error must KEEP the confirmed scan (Login::Qr
    /// with scanned=true) so the next check retries — not drop to Idle, which
    /// would re-export a QR (or, with 2FA pending, bounce to the phone form).
    #[tokio::test(flavor = "multi_thread")]
    async fn qr_scan_password_probe_error_keeps_scan_for_retry() {
        let dir = tree("qr-retry");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache").join("media"));
        let home = account_dir(&dir.join("data"), "0");
        std::fs::create_dir_all(&home).unwrap();
        seed_auth_db(&home);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "0");
            inner.active = "0".to_owned();
            inner.accounts.get_mut("0").unwrap().login = Login::Qr {
                svg: "<svg/>".into(),
                scanned: Arc::new(std::sync::atomic::AtomicBool::new(true)),
                expires: 0,
            };
        }
        {
            let mut net = tg.test_net.lock().unwrap();
            net.password_err = Some(UiError::new("NETWORK", "transient getPassword failure"));
            net.password = Some(None);
            net.authorized = Some(true);
            net.me = Some(Me { id: 88, ..Default::default() });
        }
        // First check: the probe fails, but the confirmed scan is kept.
        assert!(tg.state().await.is_err());
        {
            let inner = tg.inner.lock().await;
            match &inner.accounts.get("0").unwrap().login {
                Login::Qr { scanned, .. } => {
                    assert!(scanned.load(std::sync::atomic::Ordering::Relaxed));
                }
                _ => panic!("the confirmed scan must survive a transient probe error"),
            }
        }
        // Second check: the probe recovers → Ready, no second scan required.
        let state = tg.state().await.unwrap();
        assert!(matches!(&state, UiState::Ready { me } if me.id == 88));
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A scan that finished while back_to_phone queued on the lock must not drag
    /// the now-authorized account back to the phone form (it stuck until restart).
    #[tokio::test(flavor = "multi_thread")]
    async fn back_to_phone_on_ready_account_returns_ready() {
        let dir = tree("qr-back-guard");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache").join("media"));
        let home = account_dir(&dir.join("data"), "77");
        std::fs::create_dir_all(&home).unwrap();
        seed_auth_db(&home);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "77");
            let conn = tg.connect(&mut inner, "77").await.unwrap();
            conn.me = Some(Me { id: 77, name: "Ready".into(), ..Default::default() });
            inner.active = "77".to_owned();
        }
        let state = tg.back_to_phone().await.unwrap();
        assert!(matches!(&state, UiState::Ready { me } if me.id == 77));
        let inner = tg.inner.lock().await;
        assert!(
            matches!(inner.accounts.get("77").unwrap().login, Login::Idle),
            "a Ready account must not be reset to the phone form"
        );
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Same guard for login_qr: a finished account returns Ready, not a fresh QR
    /// export (which would answer Success and trap the user on the phone form).
    #[tokio::test(flavor = "multi_thread")]
    async fn login_qr_on_ready_account_returns_ready() {
        let dir = tree("qr-login-guard");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache").join("media"));
        let home = account_dir(&dir.join("data"), "77");
        std::fs::create_dir_all(&home).unwrap();
        seed_auth_db(&home);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "77");
            let conn = tg.connect(&mut inner, "77").await.unwrap();
            conn.me = Some(Me { id: 77, name: "Ready".into(), ..Default::default() });
            inner.active = "77".to_owned();
        }
        let state = tg.login_qr().await.unwrap();
        assert!(matches!(&state, UiState::Ready { me } if me.id == 77));
        let inner = tg.inner.lock().await;
        assert!(matches!(inner.accounts.get("77").unwrap().login, Login::Idle));
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// With the local clock ahead of the server (skew) an "expired" QR must not
    /// be re-exported on every 2 s check: within the throttle interval the same
    /// QR is kept (scannable), instead of churning a token faster than a scan.
    #[tokio::test(flavor = "multi_thread")]
    async fn expired_qr_reexport_is_throttled() {
        let dir = tree("qr-throttle");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache").join("media"));
        let home = account_dir(&dir.join("data"), "0");
        std::fs::create_dir_all(&home).unwrap();
        seed_auth_db(&home);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "0");
            inner.active = "0".to_owned();
            inner.accounts.get_mut("0").unwrap().login = Login::Qr {
                svg: "<svg/>".into(),
                scanned: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                expires: 1, // long past by the local clock
            };
            inner.qr_exported_at.insert("0".to_owned(), std::time::Instant::now());
        }
        let state = tg.state().await.unwrap();
        assert!(matches!(&state, UiState::NeedQr { token, expires } if token == "<svg/>" && *expires == 1));
        let inner = tg.inner.lock().await;
        assert!(
            matches!(inner.accounts.get("0").unwrap().login, Login::Qr { .. }),
            "the throttle must keep the QR, not drop to Idle and re-export"
        );
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Exporting a QR for a new slot retires the previous slot's stale QR (its
    /// poller is gone — the generation is global), so cancelling an add does not
    /// leave the old account showing a code nobody watches.
    #[tokio::test(flavor = "multi_thread")]
    async fn retire_other_qr_drops_stale_qr_of_previous_slot() {
        let dir = tree("qr-retire");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache").join("media"));
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "111");
            tg.ensure_account(&mut inner, "pending-1");
            inner.accounts.get_mut("111").unwrap().login = Login::Qr {
                svg: "<a/>".into(),
                scanned: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                expires: 0,
            };
            inner.qr_slot = Some("111".to_owned());

            Telegram::retire_other_qr(&mut inner, "pending-1");
            assert!(matches!(inner.accounts.get("111").unwrap().login, Login::Idle));
            assert_eq!(inner.qr_slot.as_deref(), Some("pending-1"));

            // Re-exporting for the SAME slot keeps its QR.
            inner.accounts.get_mut("pending-1").unwrap().login = Login::Qr {
                svg: "<b/>".into(),
                scanned: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                expires: 0,
            };
            Telegram::retire_other_qr(&mut inner, "pending-1");
            assert!(matches!(inner.accounts.get("pending-1").unwrap().login, Login::Qr { .. }));
        }
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The poller's decision table, unit-tested without a network seam. A
    /// confirmed scan (Success OR 2FA's SESSION_PASSWORD_NEEDED) flips scanned;
    /// a migration switches DC/token; dead tokens/keys stop; transient errors
    /// retry. SESSION_PASSWORD_NEEDED must be Confirmed, not Stop/Retry — that
    /// fall-through was the "no cloud password after QR" bug.
    #[test]
    fn poll_step_decision_table() {
        use grammers_client::sender::RpcError;
        let rpc = |code: i32, name: &str| {
            InvocationError::Rpc(RpcError {
                code,
                name: name.to_owned(),
                value: None,
                caused_by: None,
            })
        };
        let success = tl::enums::auth::LoginToken::Success(tl::types::auth::LoginTokenSuccess {
            authorization: tl::enums::auth::Authorization::Authorization(
                tl::types::auth::Authorization {
                    setup_password_required: false,
                    otherwise_relogin_days: None,
                    tmp_sessions: None,
                    future_auth_token: None,
                    user: tl::enums::User::Empty(tl::types::UserEmpty { id: 0 }),
                },
            ),
        });
        assert!(matches!(poll_step(Ok(success)), PollStep::Confirmed));
        assert!(matches!(
            poll_step(Ok(tl::enums::auth::LoginToken::MigrateTo(
                tl::types::auth::LoginTokenMigrateTo { dc_id: 4, token: vec![9] }
            ))),
            PollStep::Migrate { dc_id: 4, .. }
        ));
        assert!(matches!(
            poll_step(Ok(tl::enums::auth::LoginToken::Token(tl::types::auth::LoginToken {
                expires: 99,
                token: vec![1],
            }))),
            PollStep::Waiting(ref t) if t == &vec![1]
        ));
        // 2FA: the scan is confirmed even though the import "failed" (by name,
        // regardless of the 400/401 code Telegram uses).
        assert!(matches!(poll_step(Err(rpc(400, "SESSION_PASSWORD_NEEDED"))), PollStep::Confirmed));
        assert!(matches!(poll_step(Err(rpc(401, "SESSION_PASSWORD_NEEDED"))), PollStep::Confirmed));
        // Dead token / unregistered key / torn-down pool: stop.
        assert!(matches!(poll_step(Err(rpc(400, "AUTH_TOKEN_EXPIRED"))), PollStep::Stop));
        assert!(matches!(poll_step(Err(rpc(401, "AUTH_KEY_UNREGISTERED"))), PollStep::Stop));
        assert!(matches!(poll_step(Err(InvocationError::Dropped("pool gone"))), PollStep::Stop));
        // Transient: flood / network / unknown DC → retry.
        assert!(matches!(poll_step(Err(rpc(420, "FLOOD_WAIT"))), PollStep::Retry(None)));
        assert!(matches!(
            poll_step(Err(InvocationError::Rpc(RpcError {
                code: 420,
                name: "FLOOD_WAIT".to_owned(),
                value: Some(5),
                caused_by: None,
            }))),
            PollStep::Retry(Some(5))
        ));
        assert!(matches!(
            poll_step(Err(InvocationError::Io(std::io::Error::new(std::io::ErrorKind::Other, "blip")))),
            PollStep::Retry(None)
        ));
        assert!(matches!(poll_step(Err(InvocationError::InvalidDc)), PollStep::Retry(None)));
    }

    /// R1 regression: a numeric re-login slot (revoked session) is adopted in
    /// place — `adopt` skips the rename when slot==final_slot, so a lingering
    /// Qr{scanned} would loop finish_qr_login→ready→current_for forever under the
    /// lock. The no-password path clears the login first; this must terminate.
    #[tokio::test(flavor = "multi_thread")]
    async fn qr_scan_numeric_slot_finishes_ready_without_loop() {
        let dir = tree("qr-numeric");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache").join("media"));
        let home = account_dir(&dir.join("data"), "88");
        std::fs::create_dir_all(&home).unwrap();
        seed_auth_db(&home);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "88");
            inner.active = "88".to_owned();
            inner.accounts.get_mut("88").unwrap().login = Login::Qr {
                svg: "<svg/>".into(),
                scanned: Arc::new(std::sync::atomic::AtomicBool::new(true)),
                expires: 0,
            };
        }
        {
            let mut net = tg.test_net.lock().unwrap();
            net.password = Some(None);
            net.authorized = Some(true);
            net.me = Some(Me { id: 88, name: "Re-login".into(), ..Default::default() });
        }
        let state = tg.state().await.unwrap();
        assert!(matches!(&state, UiState::Ready { me } if me.id == 88));
        let inner = tg.inner.lock().await;
        assert!(matches!(inner.accounts.get("88").unwrap().login, Login::Idle));
        let conn = inner.accounts.get("88").unwrap().connection.as_ref().unwrap();
        assert!(conn.me.as_ref().is_some_and(|me| me.id == 88));
        assert!(conn.update_task.is_some());
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// R2: retiring another slot's QR must KEEP a confirmed scan (scanned=true):
    /// finish_qr_login completes it without the poller, and dropping it would
    /// force a second scan (with 2FA pending it cannot self-recover).
    #[tokio::test(flavor = "multi_thread")]
    async fn retire_other_qr_keeps_confirmed_scan() {
        let dir = tree("qr-retire-scanned");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache").join("media"));
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "111");
            tg.ensure_account(&mut inner, "pending-1");
            inner.accounts.get_mut("111").unwrap().login = Login::Qr {
                svg: "<a/>".into(),
                scanned: Arc::new(std::sync::atomic::AtomicBool::new(true)),
                expires: 0,
            };
            inner.qr_slot = Some("111".to_owned());
            Telegram::retire_other_qr(&mut inner, "pending-1");
            assert!(matches!(
                &inner.accounts.get("111").unwrap().login,
                Login::Qr { scanned, .. } if scanned.load(std::sync::atomic::Ordering::Relaxed)
            ));
        }
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// R3: back_to_phone on a slot with a confirmed scan but me=None (2FA
    /// pending, finish in flight) must yield to the password screen, not reset
    /// the account to the phone form.
    #[tokio::test(flavor = "multi_thread")]
    async fn back_to_phone_on_confirmed_scan_yields() {
        let dir = tree("qr-back-scanned");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache").join("media"));
        let home = account_dir(&dir.join("data"), "0");
        std::fs::create_dir_all(&home).unwrap();
        seed_auth_db(&home);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "0");
            inner.active = "0".to_owned();
            inner.accounts.get_mut("0").unwrap().login = Login::Qr {
                svg: "<svg/>".into(),
                scanned: Arc::new(std::sync::atomic::AtomicBool::new(true)),
                expires: 0,
            };
        }
        tg.test_net.lock().unwrap().password = Some(Some(test_password_token(Some("hint"))));
        let state = tg.back_to_phone().await.unwrap();
        assert!(matches!(&state, UiState::NeedPassword { .. }));
        let inner = tg.inner.lock().await;
        assert!(matches!(inner.accounts.get("0").unwrap().login, Login::PasswordNeeded(_)));
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Once the throttle interval passes, an expired QR is dropped and a
    /// re-export attempted (offline it falls back to the phone form). Proves the
    /// throttle does not permanently freeze a genuinely expired token.
    #[tokio::test(flavor = "multi_thread")]
    async fn expired_qr_reexport_after_interval() {
        let dir = tree("qr-throttle-release");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache").join("media"));
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "0");
            inner.active = "0".to_owned();
            inner.accounts.get_mut("0").unwrap().login = Login::Qr {
                svg: "<old/>".into(),
                scanned: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                expires: 1,
            };
            inner.qr_exported_at.insert(
                "0".to_owned(),
                std::time::Instant::now()
                    .checked_sub(std::time::Duration::from_secs(16))
                    .expect("machine uptime exceeds the throttle interval"),
            );
        }
        // Force the re-export to fail so the phone fallback is deterministic
        // (the machine may be online; a real export would return a fresh QR).
        tg.test_net.lock().unwrap().export_err = Some(UiError::new("NETWORK", "offline (test)"));
        let state = tg.state().await.unwrap();
        assert!(matches!(state, UiState::NeedPhone));
        let inner = tg.inner.lock().await;
        assert!(
            matches!(inner.accounts.get("0").unwrap().login, Login::Idle),
            "the stale QR must be dropped for re-export once the interval passes"
        );
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// B3: refreshing a QR whose scan is already confirmed must resolve the
    /// login (password/Ready), not export a fresh token that discards the scan.
    #[tokio::test(flavor = "multi_thread")]
    async fn qr_refresh_on_confirmed_scan_resolves_without_export() {
        let dir = tree("qr-refresh-scanned");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache").join("media"));
        let home = account_dir(&dir.join("data"), "0");
        std::fs::create_dir_all(&home).unwrap();
        seed_auth_db(&home);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "0");
            inner.active = "0".to_owned();
            inner.accounts.get_mut("0").unwrap().login = Login::Qr {
                svg: "<svg/>".into(),
                scanned: Arc::new(std::sync::atomic::AtomicBool::new(true)),
                expires: 0,
            };
        }
        {
            let mut net = tg.test_net.lock().unwrap();
            net.password = Some(Some(test_password_token(Some("hint"))));
            net.export_err = Some(UiError::new("NETWORK", "must not export on a confirmed scan"));
        }
        let state = tg.qr_refresh().await.unwrap();
        assert!(matches!(&state, UiState::NeedPassword { .. }));
        // The export seam was never consumed: no fresh token was exported.
        assert!(tg.test_net.lock().unwrap().export_err.is_some());
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// B1: a confirmed scan whose password probe returns None on an UNAUTHORIZED
    /// session (pending reset / stripped 2FA / malformed reply) must drop the
    /// scan and re-export, not retry finish_qr_login forever under the lock
    /// (every login command yields to the confirmed scan, so there was no
    /// non-destructive escape). Offline the re-export falls back to NeedPhone.
    #[tokio::test(flavor = "multi_thread")]
    async fn qr_scan_unauthorized_no_password_reexports_not_loops() {
        let dir = tree("qr-b1");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache").join("media"));
        let home = account_dir(&dir.join("data"), "0");
        std::fs::create_dir_all(&home).unwrap();
        seed_auth_db(&home);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "0");
            inner.active = "0".to_owned();
            inner.accounts.get_mut("0").unwrap().login = Login::Qr {
                svg: "<svg/>".into(),
                scanned: Arc::new(std::sync::atomic::AtomicBool::new(true)),
                expires: 0,
            };
        }
        {
            let mut net = tg.test_net.lock().unwrap();
            net.password = Some(None);
            net.authorized = Some(false);
            net.export_err = Some(UiError::new("NETWORK", "offline (test)"));
        }
        let state = tg.state().await.unwrap();
        assert!(matches!(state, UiState::NeedPhone));
        let inner = tg.inner.lock().await;
        assert!(
            matches!(inner.accounts.get("0").unwrap().login, Login::Idle),
            "the dead confirmed scan must be dropped, not retried forever"
        );
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A1: after current_for's fetch_me fails on an authorized session it leaves
    /// a dead half-build (me=None, no update task). The scheduled retry
    /// (connect_slot) must rebuild it, not return early and strand the account
    /// offline until a user action.
    #[tokio::test(flavor = "multi_thread")]
    async fn connect_slot_rebuilds_dead_half_build_after_fetch_me_failure() {
        let dir = tree("a1-retry");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache").join("media"));
        let home = account_dir(&dir.join("data"), "77");
        std::fs::create_dir_all(&home).unwrap();
        seed_auth_db(&home);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "77");
            inner.active = "77".to_owned();
        }
        {
            let mut net = tg.test_net.lock().unwrap();
            net.authorized = Some(true);
            net.me_err = Some(UiError::new("NETWORK", "transient get_me failure"));
            net.me = Some(Me { id: 77, name: "X".into(), ..Default::default() });
        }
        // state(): probe ok, fetch_me fails → Err, leaving a dead half-build.
        assert!(tg.state().await.is_err());
        {
            let inner = tg.inner.lock().await;
            let conn = inner.accounts.get("77").unwrap().connection.as_ref().unwrap();
            assert!(conn.me.is_none(), "fetch_me failure leaves me=None");
        }
        // The retry rebuilds the half-build and recovers the identity.
        tg.connect_slot("77").await;
        let inner = tg.inner.lock().await;
        let conn = inner.accounts.get("77").unwrap().connection.as_ref().unwrap();
        assert!(conn.me.as_ref().is_some_and(|me| me.id == 77));
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A3: when the poller reports the token dead server-side but the local
    /// clock still thinks it is valid (clock-behind skew), current_for must
    /// re-export instead of showing a dead QR until the local expiry.
    #[tokio::test(flavor = "multi_thread")]
    async fn dead_qr_token_reexports_despite_local_clock() {
        let dir = tree("qr-dead");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache").join("media"));
        let home = account_dir(&dir.join("data"), "0");
        std::fs::create_dir_all(&home).unwrap();
        seed_auth_db(&home);
        let future = (SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs()
            + 3600) as i32;
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "0");
            inner.active = "0".to_owned();
            inner.accounts.get_mut("0").unwrap().login = Login::Qr {
                svg: "<dead/>".into(),
                scanned: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                expires: future, // locally still valid
            };
            inner.qr_exported_at.insert(
                "0".to_owned(),
                std::time::Instant::now()
                    .checked_sub(std::time::Duration::from_secs(16))
                    .expect("uptime exceeds the throttle interval"),
            );
        }
        let cur_gen = tg.qr_generation.load(std::sync::atomic::Ordering::Relaxed);
        tg.qr_dead.store(cur_gen, std::sync::atomic::Ordering::Relaxed);
        tg.test_net.lock().unwrap().export_err = Some(UiError::new("NETWORK", "offline (test)"));
        let state = tg.state().await.unwrap();
        assert!(matches!(state, UiState::NeedPhone));
        let inner = tg.inner.lock().await;
        assert!(
            matches!(inner.accounts.get("0").unwrap().login, Login::Idle),
            "the dead QR must be dropped for re-export despite the local clock"
        );
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// T2: back_to_phone from the QR-originated password screen resets only the
    /// login step to Phone; the QR-imported auth key survives so the phone flow
    /// reuses it (no wipe, no second scan).
    #[tokio::test(flavor = "multi_thread")]
    async fn back_to_phone_on_password_needed_keeps_auth_key() {
        let dir = tree("qr-back-pwd");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache").join("media"));
        let home = account_dir(&dir.join("data"), "0");
        std::fs::create_dir_all(&home).unwrap();
        seed_auth_db(&home);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "0");
            inner.active = "0".to_owned();
            inner.accounts.get_mut("0").unwrap().login =
                Login::PasswordNeeded(test_password_token(Some("h")));
        }
        let state = tg.back_to_phone().await.unwrap();
        assert!(matches!(state, UiState::NeedPhone));
        {
            let inner = tg.inner.lock().await;
            assert!(matches!(inner.accounts.get("0").unwrap().login, Login::Phone));
        }
        let mut inner = tg.inner.lock().await;
        let conn = tg.connect(&mut inner, "0").await.unwrap();
        assert!(conn.session.has_auth_key(), "the QR-imported key must survive");
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// T3: the SRP/KDF validation guard rejects anything check_password would
    /// panic on (Unknown KDF, missing srp_b/srp_id, no password flag, pending
    /// reset, g outside 2..=7, non-256-byte p, over-long srp_b/secure_random)
    /// and accepts only the full sane ModPow parameter set.
    #[test]
    fn password_token_from_rejects_malformed_srp() {
        let modpow = |g: i32, p: Vec<u8>| {
            tl::enums::PasswordKdfAlgo::Sha256Sha256Pbkdf2Hmacsha512iter100000Sha256ModPow(
                tl::types::PasswordKdfAlgoSha256Sha256Pbkdf2Hmacsha512iter100000Sha256ModPow {
                    salt1: vec![1],
                    salt2: vec![2],
                    g,
                    p,
                },
            )
        };
        let base = tl::types::account::Password {
            has_recovery: false,
            has_secure_values: false,
            has_password: true,
            current_algo: Some(modpow(3, vec![0; 256])),
            srp_b: Some(vec![5; 256]),
            srp_id: Some(7),
            hint: None,
            email_unconfirmed_pattern: None,
            new_algo: tl::enums::PasswordKdfAlgo::Unknown,
            new_secure_algo: tl::enums::SecurePasswordKdfAlgo::Unknown,
            secure_random: vec![0; 256],
            pending_reset_date: None,
            login_email_pattern: None,
        };
        assert!(Telegram::password_token_from(base.clone()).is_some());
        let mut unknown = base.clone();
        unknown.current_algo = Some(tl::enums::PasswordKdfAlgo::Unknown);
        assert!(Telegram::password_token_from(unknown).is_none());
        let mut no_b = base.clone();
        no_b.srp_b = None;
        assert!(Telegram::password_token_from(no_b).is_none());
        let mut no_id = base.clone();
        no_id.srp_id = None;
        assert!(Telegram::password_token_from(no_id).is_none());
        let mut no_flag = base.clone();
        no_flag.has_password = false;
        assert!(Telegram::password_token_from(no_flag).is_none());
        let mut no_algo = base.clone();
        no_algo.current_algo = None;
        assert!(Telegram::password_token_from(no_algo).is_none());
        // g outside 2..=7 → check_p_and_g would panic.
        let mut bad_g = base.clone();
        bad_g.current_algo = Some(modpow(1, vec![0; 256]));
        assert!(Telegram::password_token_from(bad_g).is_none());
        let mut bad_g2 = base.clone();
        bad_g2.current_algo = Some(modpow(8, vec![0; 256]));
        assert!(Telegram::password_token_from(bad_g2).is_none());
        // p not 256 bytes → unguarded re-fetch / check_p_and_g.
        let mut bad_p = base.clone();
        bad_p.current_algo = Some(modpow(3, vec![0; 255]));
        assert!(Telegram::password_token_from(bad_p).is_none());
        // srp_b / secure_random over 256 bytes → pad_to_256 overflow.
        let mut long_b = base.clone();
        long_b.srp_b = Some(vec![0; 257]);
        assert!(Telegram::password_token_from(long_b).is_none());
        let mut long_r = base;
        long_r.secure_random = vec![0; 257];
        assert!(Telegram::password_token_from(long_r).is_none());
    }

    /// S2 integration: a malformed raw GetPassword reply (Unknown KDF) flows
    /// through probe_password's REAL guard → None → finish_qr_login re-exports
    /// (offline fallback), instead of handing check_password a panic token.
    #[tokio::test(flavor = "multi_thread")]
    async fn qr_scan_malformed_password_raw_reexports() {
        let dir = tree("qr-raw-malformed");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache").join("media"));
        let home = account_dir(&dir.join("data"), "0");
        std::fs::create_dir_all(&home).unwrap();
        seed_auth_db(&home);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "0");
            inner.active = "0".to_owned();
            inner.accounts.get_mut("0").unwrap().login = Login::Qr {
                svg: "<svg/>".into(),
                scanned: Arc::new(std::sync::atomic::AtomicBool::new(true)),
                expires: 0,
            };
        }
        {
            let mut net = tg.test_net.lock().unwrap();
            net.password_raw = Some(tl::types::account::Password {
                has_recovery: false,
                has_secure_values: false,
                has_password: true,
                current_algo: Some(tl::enums::PasswordKdfAlgo::Unknown),
                srp_b: None,
                srp_id: None,
                hint: None,
                email_unconfirmed_pattern: None,
                new_algo: tl::enums::PasswordKdfAlgo::Unknown,
                new_secure_algo: tl::enums::SecurePasswordKdfAlgo::Unknown,
                secure_random: Vec::new(),
                pending_reset_date: None,
                login_email_pattern: None,
            });
            net.authorized = Some(false);
            net.export_err = Some(UiError::new("NETWORK", "offline (test)"));
        }
        let state = tg.state().await.unwrap();
        assert!(matches!(state, UiState::NeedPhone));
        let inner = tg.inner.lock().await;
        assert!(matches!(inner.accounts.get("0").unwrap().login, Login::Idle));
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// THE live bug: Telegram answers auth.exportLoginToken itself with
    /// SESSION_PASSWORD_NEEDED for a 2FA account. The export error used to be
    /// swallowed into a phone-form fallback, so the cloud-password field never
    /// appeared. Now it must show the password screen (via account.getPassword).
    #[tokio::test(flavor = "multi_thread")]
    async fn qr_export_session_password_needed_shows_password_screen() {
        let dir = tree("qr-export-2fa");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache").join("media"));
        let home = account_dir(&dir.join("data"), "0");
        std::fs::create_dir_all(&home).unwrap();
        seed_auth_db(&home);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "0");
            inner.active = "0".to_owned();
        }
        {
            let mut net = tg.test_net.lock().unwrap();
            net.authorized = Some(false);
            net.export_err = Some(UiError::new(
                "SESSION_PASSWORD_NEEDED",
                "rpc error 401: SESSION_PASSWORD_NEEDED caused by auth.exportLoginToken",
            ));
            net.password = Some(Some(test_password_token(Some("cloud hint"))));
        }
        let state = tg.state().await.unwrap();
        assert!(matches!(&state, UiState::NeedPassword { hint } if hint.as_deref() == Some("cloud hint")));
        let inner = tg.inner.lock().await;
        assert!(matches!(inner.accounts.get("0").unwrap().login, Login::PasswordNeeded(_)));
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Same export-SESSION_PASSWORD_NEEDED handling via the explicit login_qr
    /// button (not just the automatic state() path).
    #[tokio::test(flavor = "multi_thread")]
    async fn login_qr_export_session_password_needed_shows_password() {
        let dir = tree("qr-loginqr-2fa");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache").join("media"));
        let home = account_dir(&dir.join("data"), "0");
        std::fs::create_dir_all(&home).unwrap();
        seed_auth_db(&home);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "0");
            inner.active = "0".to_owned();
            inner.accounts.get_mut("0").unwrap().login = Login::Phone;
        }
        {
            let mut net = tg.test_net.lock().unwrap();
            net.export_err = Some(UiError::new("SESSION_PASSWORD_NEEDED", "401"));
            net.password = Some(Some(test_password_token(Some("h"))));
        }
        let state = tg.login_qr().await.unwrap();
        assert!(matches!(&state, UiState::NeedPassword { .. }));
        let inner = tg.inner.lock().await;
        assert!(matches!(inner.accounts.get("0").unwrap().login, Login::PasswordNeeded(_)));
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// F-2: a login that finishes BETWEEN reconnect_all's snapshot and its
    /// rebuild must be treated as READY: the rebuild goes through
    /// disconnect + connect_slot so the account keeps a live update task.
    /// Acting on the stale mid-login snapshot rebuilt the pool without an
    /// update task — a deaf account that never rings again.
    #[tokio::test(flavor = "multi_thread")]
    async fn reconnect_treats_account_that_became_ready_as_ready() {
        let dir = tree("f2-ready-race");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        tg.settings.set_proxy_url("10.0.0.2:1080").unwrap();
        let home = account_dir(&data, "77");
        std::fs::create_dir_all(&home).unwrap();
        seed_auth_db(&home);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "77");
            tg.connect(&mut inner, "77").await.unwrap().me = None; // mid-login
            inner.accounts.get_mut("77").unwrap().login = Login::Phone;
        }
        {
            let mut net = tg.test_net.lock().unwrap();
            net.authorized = Some(true);
            net.me = Some(Me { id: 77, name: "Jane".into(), ..Default::default() });
        }
        let gate = ReconnectGate {
            parked: Arc::new(tokio::sync::Notify::new()),
            resume: Arc::new(tokio::sync::Notify::new()),
        };
        *tg.reconnect_gate.lock().unwrap() = Some(gate.clone());

        tokio::join!(
            async { tg.reconnect_all().await },
            async {
                // Wait until reconnect_all reaches its rebuild decision, then
                // finish the login behind its back (mid-login → ready).
                gate.parked.notified().await;
                {
                    let mut inner = tg.inner.lock().await;
                    let account = inner.accounts.get_mut("77").unwrap();
                    account.login = Login::Idle;
                    account.connection.as_mut().unwrap().me =
                        Some(Me { id: 77, name: "Jane".into(), ..Default::default() });
                }
                gate.resume.notify_one();
            }
        );

        let inner = tg.inner.lock().await;
        let account = inner.accounts.get("77").expect("the account survives the rebuild");
        let connection = account
            .connection
            .as_ref()
            .expect("the now-ready account is rebuilt, not dropped");
        assert!(connection.me.is_some(), "the finished identity is kept");
        assert!(
            connection.update_task.is_some(),
            "a ready account rebuilt by reconnect_all must run its update task (not go deaf)"
        );
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// F-4: offline, a corrupt account.json must not bounce a signed-in
    /// account to the phone screen: current_for serves the recovered cached
    /// identity (the B9 fallback) exactly like an intact file.
    #[tokio::test(flavor = "multi_thread")]
    async fn offline_current_for_uses_recovered_identity() {
        let dir = tree("f4-offline-state");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        let home = account_dir(&data, "222");
        std::fs::create_dir_all(&home).unwrap();
        seed_auth_db(&home);
        std::fs::write(home.join(ACCOUNT_FILE), b"{corrupt").unwrap();
        tg.settings.set_active_slot("222");
        tg.test_net.lock().unwrap().offline = true;

        let state = tg.state().await.unwrap();
        assert!(
            matches!(&state, UiState::Ready { me } if me.id == 222),
            "offline + corrupt account.json must serve the recovered identity, not NeedPhone"
        );
        let inner = tg.inner.lock().await;
        let connection = inner.accounts["222"]
            .connection
            .as_ref()
            .expect("the offline account holds a connection");
        assert!(connection.me.is_some(), "the recovered identity is cached");
        assert!(connection.update_task.is_some(), "the recovered identity unlocks updates");
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// F-4: the startup/reconnect path (connect_slot) also serves the
    /// recovered identity offline instead of leaving a connection with no
    /// identity — which the supervisor reads as a revoked session and stands
    /// down from, leaving the account permanently offline.
    #[tokio::test(flavor = "multi_thread")]
    async fn offline_connect_slot_uses_recovered_identity() {
        let dir = tree("f4-offline-connect");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        let home = account_dir(&data, "222");
        std::fs::create_dir_all(&home).unwrap();
        seed_auth_db(&home);
        std::fs::write(home.join(ACCOUNT_FILE), b"{corrupt").unwrap();
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "222");
            inner.active = "222".to_owned();
        }
        tg.test_net.lock().unwrap().offline = true;

        tg.connect_slot("222").await;

        let inner = tg.inner.lock().await;
        let connection = inner.accounts["222"]
            .connection
            .as_ref()
            .expect("connect_slot builds the connection");
        assert_eq!(
            connection.me.as_ref().map(|me| me.id),
            Some(222),
            "the recovered identity must be cached on the connection"
        );
        assert!(connection.update_task.is_some(), "the recovered identity unlocks updates");
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// F-5: the B9 fallback must not resurrect a scratch/empty numeric
    /// directory as an account. A slot with NO database (the first-run "0"
    /// left behind by an abandoned login, an empty stray dir) is not an
    /// account and must not be listed.
    #[test]
    fn empty_numeric_slot_without_database_is_not_listed() {
        let dir = tree("f5-empty-slot");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        std::fs::create_dir_all(account_dir(&data, "0")).unwrap();
        std::fs::create_dir_all(account_dir(&data, "333")).unwrap();

        let list = tg.accounts_list();
        assert!(
            list.is_empty(),
            "a numeric dir without a session is not an account ({} listed)",
            list.len()
        );
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// F-5: a database without an auth key AND without a self peer is not a
    /// signed-in account either (a never-finished login): the fallback stays
    /// out even though the slot name is numeric.
    #[test]
    fn numeric_slot_with_keyless_database_is_not_listed() {
        let dir = tree("f5-keyless-slot");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        let home = account_dir(&data, "333");
        std::fs::create_dir_all(&home).unwrap();
        {
            let db = store::open(home.join(DB_FILE)).unwrap();
            let conn = db.lock().unwrap();
            conn.execute("INSERT INTO dc_home VALUES (2)", []).unwrap();
            conn.execute(
                "INSERT INTO dc_option (dc_id, ipv4, ipv6, auth_key) VALUES (2, '127.0.0.1:443', '', NULL)",
                [],
            )
            .unwrap();
        }

        let list = tg.accounts_list();
        assert!(
            list.is_empty(),
            "a keyless session is not a signed-in account ({} listed)",
            list.len()
        );
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// F-5 / final-accept #2: the first-run scratch "0" can carry a real auth
    /// key (QR ExportLoginToken writes one before the user finishes logging
    /// in). Abandoning the login leaves that key behind with no account.json
    /// and no self peer — it must NOT resurrect as a ghost "Account 0".
    #[test]
    fn first_run_scratch_zero_with_qr_export_key_is_not_listed() {
        let dir = tree("f5-scratch-zero");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        let home = account_dir(&data, "0");
        std::fs::create_dir_all(&home).unwrap();
        {
            let db = store::open(home.join(DB_FILE)).unwrap();
            let conn = db.lock().unwrap();
            conn.execute("INSERT INTO dc_home VALUES (2)", []).unwrap();
            conn.execute(
                "INSERT INTO dc_option (dc_id, ipv4, ipv6, auth_key) VALUES (2, '127.0.0.1:443', '', X'0102')",
                [],
            )
            .unwrap();
        }

        let list = tg.accounts_list();
        assert!(
            list.is_empty(),
            "the abandoned first-run scratch 0 must not become Account 0 ({} listed)",
            list.len()
        );
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// F-5: the self peer alone is enough to recover an identity (a session
    /// whose auth key row is gone but whose peer cache names the account).
    #[test]
    fn self_peer_without_auth_key_still_recovers_identity() {
        let dir = tree("f5-self-peer-only");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        let home = account_dir(&data, "444");
        std::fs::create_dir_all(&home).unwrap();
        {
            let db = store::open(home.join(DB_FILE)).unwrap();
            let conn = db.lock().unwrap();
            conn.execute(
                "INSERT INTO peer_info (peer_id, hash, subtype) VALUES (444, NULL, 1)",
                [],
            )
            .unwrap();
        }
        std::fs::write(home.join(ACCOUNT_FILE), b"{corrupt").unwrap();

        let list = tg.accounts_list();
        let recovered = list.iter().find(|a| a.slot == "444");
        assert!(recovered.is_some(), "the self peer keeps the slot visible");
        assert_eq!(recovered.unwrap().user_id, 444);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// B5/F-6: adopting a finished "add another account" login demotes the
    /// PREVIOUS active to lazy (its pool/update task stop, its data stays for
    /// the unread sweep) — the same invariant a manual switch keeps.
    #[tokio::test(flavor = "multi_thread")]
    async fn adopt_demotes_previous_active_when_lazy() {
        let dir = tree("b5-adopt-demote");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        seed_ready_account(&data, "111", 111);
        seed_ready_account(&data, "222", 222);
        tg.settings.set("lazyAccounts", true).unwrap();
        let pending = account_dir(&data, "pending-1");
        std::fs::create_dir_all(&pending).unwrap();
        seed_auth_db(&pending);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "111");
            tg.connect(&mut inner, "111").await.unwrap().me =
                Some(Me { id: 111, name: "Alice".into(), ..Default::default() });
            tg.ensure_account(&mut inner, "222");
            tg.ensure_account(&mut inner, "pending-1");
            inner.adding = Some("pending-1".to_owned());
            inner.active = "111".to_owned();
        }

        tg.adopt_pending(222, "Bob", None, None, None).await.unwrap();

        let inner = tg.inner.lock().await;
        assert_eq!(inner.active, "222");
        assert!(inner.lazy.contains("111"), "the previous active is demoted to lazy");
        assert!(
            inner.accounts["111"].connection.is_none(),
            "the demoted account's pool/update task are stopped"
        );
        assert!(!inner.lazy.contains("222"), "the adopted active account is not lazy");
        drop(inner);
        // The demoted account's data survives for the unread sweep.
        assert!(account_dir(&data, "111").join(DB_FILE).is_file());
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// B5/F-6: with lazyAccounts OFF the previous active stays fully live
    /// after an adopt — every account keeps ringing (pre-E1 behavior).
    #[tokio::test(flavor = "multi_thread")]
    async fn adopt_keeps_previous_active_live_by_default() {
        let dir = tree("b5-adopt-default");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        seed_ready_account(&data, "111", 111);
        seed_ready_account(&data, "222", 222);
        // lazyAccounts stays at its default (false).
        let pending = account_dir(&data, "pending-1");
        std::fs::create_dir_all(&pending).unwrap();
        seed_auth_db(&pending);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "111");
            tg.connect(&mut inner, "111").await.unwrap().me =
                Some(Me { id: 111, name: "Alice".into(), ..Default::default() });
            tg.ensure_account(&mut inner, "222");
            tg.ensure_account(&mut inner, "pending-1");
            inner.adding = Some("pending-1".to_owned());
            inner.active = "111".to_owned();
        }

        tg.adopt_pending(222, "Bob", None, None, None).await.unwrap();

        let inner = tg.inner.lock().await;
        assert_eq!(inner.active, "222");
        assert!(inner.lazy.is_empty(), "default off: nobody is demoted");
        let connection = inner.accounts["111"]
            .connection
            .as_ref()
            .expect("default off: the previous active stays live");
        assert!(connection.me.is_some());
        drop(inner);
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// C-3: a crash between copy and rename leaves orphaned `.part` files in
    /// deleted_media. Clearing the cache sweeps those orphans but NEVER the
    /// final preserved files — with or without a DB row they cannot be fetched
    /// from Telegram again (the anti-delete policy).
    #[test]
    fn clear_cache_sweeps_orphan_parts_but_never_preserved_files() {
        let dir = tree("c3-orphan-parts");
        let media = dir.join("media");
        let deleted = media.join("deleted_media");
        std::fs::create_dir_all(deleted.join("7")).unwrap();
        std::fs::write(deleted.join("7").join("5.jpg"), b"preserved").unwrap();
        // A legacy final preserved file could itself end in .part (sender
        // names allowed it before the denylist): it must survive.
        std::fs::write(deleted.join("7").join("7.part"), b"legacy final").unwrap();
        std::fs::write(deleted.join("7").join("9.12345.0.part"), b"interrupted").unwrap();
        std::fs::write(deleted.join("8.12345.1.jpg.part"), b"interrupted root").unwrap();
        // A fresh partial may still be downloading: it must survive.
        std::fs::write(deleted.join("7").join("11.12345.2.jpg.part"), b"in flight").unwrap();
        std::fs::write(deleted.join("7").join("notes.txt"), b"not a part").unwrap();
        // Age only the abandoned copies past the stale threshold.
        let ancient = std::time::SystemTime::now() - std::time::Duration::from_secs(2 * 60 * 60);
        for name in ["7/9.12345.0.part", "8.12345.1.jpg.part"] {
            std::fs::OpenOptions::new()
                .write(true)
                .open(deleted.join(name))
                .unwrap()
                .set_modified(ancient)
                .unwrap();
        }

        clear_cache_tree_checked(&media, &media, None, None);

        assert_eq!(
            std::fs::read(deleted.join("7").join("5.jpg")).unwrap(),
            b"preserved",
            "a preserved file survives even with no DB row in sight"
        );
        assert_eq!(
            std::fs::read(deleted.join("7").join("7.part")).unwrap(),
            b"legacy final",
            "a legacy final .part is not an interrupted partial"
        );
        assert_eq!(
            std::fs::read(deleted.join("7").join("notes.txt")).unwrap(),
            b"not a part",
            "only our partial names are swept, nothing else"
        );
        assert!(
            !deleted.join("7").join("9.12345.0.part").exists(),
            "our orphan partial copy is swept"
        );
        assert!(
            !deleted.join("8.12345.1.jpg.part").exists(),
            "root-level orphan is swept too"
        );
        assert!(
            deleted.join("7").join("11.12345.2.jpg.part").is_file(),
            "a fresh partial may still be downloading and is spared"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// C-3/A-M13: the part sweep unlinks a planted junction inside
    /// deleted_media instead of descending into it — the external target's
    /// files (parts included) are untouched.
    #[test]
    fn part_sweep_never_follows_dir_links() {
        let dir = tree("c3-part-link");
        let external = dir.join("external");
        std::fs::create_dir_all(&external).unwrap();
        std::fs::write(external.join("sentinel.txt"), b"keep").unwrap();
        std::fs::write(external.join("1.part"), b"external part").unwrap();
        let media = dir.join("media");
        let deleted = media.join("deleted_media");
        std::fs::create_dir_all(&deleted).unwrap();
        std::fs::write(deleted.join("9.12345.0.part"), b"orphan").unwrap();
        let link = deleted.join("7");
        if !make_dir_link(&link, &external) {
            eprintln!("skipping: platform refused to create a directory link");
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }

        clear_cache_tree_checked(&media, &media, None, None);

        assert_eq!(
            std::fs::read(external.join("sentinel.txt")).unwrap(),
            b"keep",
            "the external junction target must not be touched"
        );
        assert!(
            external.join("1.part").exists(),
            "the sweep never descends into the link, so external parts stay"
        );
        assert!(!link.exists(), "the junction itself is unlinked");
        assert!(!deleted.join("9.part").exists(), "real orphans are still swept");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reaction_key_strips_the_presentation_mark() {
        assert_eq!(reaction_key("❤\u{fe0f}"), "❤");
        assert_eq!(reaction_key("❤"), "❤");
        assert_eq!(reaction_key("👍"), "👍", "a mark-less emoji is unchanged");
        assert_eq!(reaction_key("🍾\u{fe0f}\u{fe0f}"), "🍾", "every occurrence goes");
    }

    /// The cache-hit decision: inside the TTL the entry answers with no
    /// network, at the boundary it is stale again.
    #[test]
    fn reaction_state_is_fresh_only_within_the_ttl() {
        let fetched_at = Instant::now();
        let state = ReactionStateCache {
            premium: false,
            free_map: HashMap::new(),
            hash: 0,
            fetched_at,
        };
        assert!(state.is_fresh(fetched_at));
        assert!(state.is_fresh(fetched_at + REACTION_STATE_TTL - Duration::from_secs(1)));
        assert!(!state.is_fresh(fetched_at + REACTION_STATE_TTL));
        assert!(!state.is_fresh(fetched_at + REACTION_STATE_TTL + Duration::from_secs(1)));
    }

    /// A lifecycle bump retires the slot's cached reaction capabilities too:
    /// a re-login (adopt) bumps without touching the map anywhere else, so a
    /// forgotten cleanup would keep the previous generation's entry alive
    /// until the slot's next logout.
    #[test]
    fn bump_lifecycle_drops_the_slot_reaction_state() {
        let dir = tree("reaction-state-bump");
        let accounts = Accounts::new(
            dir.join("config"),
            dir.join("data"),
            dir.join("cache").join("media"),
        );
        let state = |premium: bool| ReactionStateCache {
            premium,
            free_map: HashMap::from([("\u{1f44d}".to_owned(), false)]),
            hash: 7,
            fetched_at: Instant::now(),
        };
        accounts
            .reaction_state
            .write()
            .insert(("111".to_owned(), 3), Arc::new(state(false)));
        accounts
            .reaction_state
            .write()
            .insert(("222".to_owned(), 0), Arc::new(state(true)));

        accounts.bump_lifecycle("111");

        assert!(
            !accounts
                .reaction_state
                .read()
                .contains_key(&("111".to_owned(), 3)),
            "the bumped slot's entry is gone, whatever its generation"
        );
        assert!(
            accounts
                .reaction_state
                .read()
                .contains_key(&("222".to_owned(), 0)),
            "another account's capabilities are untouched"
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn outbox_can_send_before_the_first_online_update() {
        let dir = tree("outbox-ready");
        let tg = Telegram::new(dir.join("config"), dir.join("data"), dir.join("cache").join("media"));
        let handles = tg.test_seed_connected_slot("111", 111).await;
        assert_eq!(tg.ready_outbox_slots().await, ["111"]);
        tg.inner.lock().await.lazy.insert("111".to_owned());
        assert!(tg.ready_outbox_slots().await.is_empty());
        drop(handles);
        drop(tg);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn bump_lifecycle_drops_dialog_cursor_and_blocks_stale_insert() {
        let dir = tree("dialog-cursor-bump");
        let tg = Telegram::new(
            dir.join("config"),
            dir.join("data"),
            dir.join("cache").join("media"),
        );
        let h1 = tg.test_seed_connected_slot("111", 111).await;
        let h2 = tg.test_seed_connected_slot("222", 222).await;

        let _c1 = tg
            .get_or_init_dialog_cursor("111", h1.generation, true, |gen_id| DialogCursor {
                state: DialogCursorState::Done,
                loaded: 5,
                generation: gen_id,
            })
            .unwrap();
        let _c2 = tg
            .get_or_init_dialog_cursor("222", h2.generation, true, |gen_id| DialogCursor {
                state: DialogCursorState::Done,
                loaded: 2,
                generation: gen_id,
            })
            .unwrap();

        tg.bump_lifecycle("111");

        assert!(!tg.dialog_cursor.lock().unwrap().contains_key("111"));
        assert!(tg.dialog_cursor.lock().unwrap().contains_key("222"));

        let Err(err) = tg.get_or_init_dialog_cursor("111", h1.generation, true, |gen_id| DialogCursor {
            state: DialogCursorState::Done,
            loaded: 0,
            generation: gen_id,
        }) else {
            panic!("stale generation must not insert a cursor after bump_lifecycle");
        };
        assert_eq!(err.code, "ACCOUNT_GONE");
        assert!(!tg.dialog_cursor.lock().unwrap().contains_key("111"));

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn sample_message(peer_id: i64, id: i32) -> crate::store::chats::MessageRow {
        crate::store::chats::MessageRow {
            id,
            peer_id,
            sender_id: Some(peer_id),
            sender_name: "Tester".into(),
            date: 1_700_000_000 + i64::from(id),
            text: format!("msg {id}"),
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
            export_protected: None,
            topic_id: None,
            service: None,
            media_spoiler: false,
            todo: None,
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn local_message_pin_sleeping_slot_and_logout_race() {
        let dir = tree("local-pin-sleeping");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        seed_ready_account(&data, "111", 111);
        seed_ready_account(&data, "222", 222);

        // Downgrade sleeping slot 222 to schema v27 after seeding a message,
        // so `with_slot_db_local` proves it migrates old sleeping DBs in place.
        {
            let db = store::open(account_dir(&data, "222").join(DB_FILE)).unwrap();
            let mut conn = db.lock().unwrap();
            cache::save_messages(&mut conn, &[sample_message(7, 42)]).unwrap();
            conn.execute_batch(
                "DROP TABLE local_message_pins;
                 PRAGMA user_version = 27;",
            )
            .unwrap();
        }
        // Also seed a message in the active slot 111.
        {
            let db = store::open(account_dir(&data, "111").join(DB_FILE)).unwrap();
            let mut conn = db.lock().unwrap();
            cache::save_messages(&mut conn, &[sample_message(7, 10)]).unwrap();
        }

        tg.settings.set_active_slot("111");
        tg.settings.set("lazyAccounts", true).unwrap();
        {
            let mut net = tg.test_net.lock().unwrap();
            net.authorized = Some(true);
            net.me = Some(Me {
                id: 111,
                name: "Alice".into(),
                ..Default::default()
            });
        }
        tg.connect_all().await;

        {
            let inner = tg.inner.lock().await;
            assert!(inner.accounts["111"].connection.is_some());
            assert!(inner.accounts["222"].connection.is_none());
            assert!(inner.lazy.contains("222"));
        }

        // Pin/list/clear on the sleeping slot 222 without waking it.
        tg.set_local_message_pin(Some("222"), 7, 42, true).await.unwrap();
        let pins = tg.list_local_message_pins(Some("222"), 7).await.unwrap();
        assert_eq!(pins.len(), 1);
        assert_eq!(pins[0].message_id, 42);
        assert_eq!(pins[0].message.as_ref().map(|m| m.id), Some(42));
        {
            let inner = tg.inner.lock().await;
            assert!(
                inner.accounts["222"].connection.is_none(),
                "local pins must not wake a sleeping slot"
            );
            assert!(inner.lazy.contains("222"));
        }
        tg.clear_local_message_pins(Some("222"), 7).await.unwrap();
        assert!(tg.list_local_message_pins(Some("222"), 7).await.unwrap().is_empty());

        // Pin/list on the live active slot (`None` resolves to 111).
        tg.set_local_message_pin(None, 7, 10, true).await.unwrap();
        let active_pins = tg.list_local_message_pins(Some("111"), 7).await.unwrap();
        assert_eq!(active_pins.len(), 1);
        assert_eq!(active_pins[0].message_id, 10);

        // Logging-out race guard: while `is_logging_out("222")` is set, pin ops fail closed.
        tg.mark_logging_out("222");
        let err = tg
            .set_local_message_pin(Some("222"), 7, 42, true)
            .await
            .expect_err("logging-out slot must reject local pin writes");
        assert_eq!(err.code, "ACCOUNT_GONE");
        tg.clear_logging_out("222");

        // After logout, the missing slot never recreates the SQLite file on disk.
        tg.accounts_logout("222").await.unwrap();
        assert!(!account_dir(&data, "222").exists());
        let gone_err = tg
            .set_local_message_pin(Some("222"), 7, 42, true)
            .await
            .expect_err("logged-out slot must fail closed");
        assert_eq!(gone_err.code, "ACCOUNT_GONE");
        assert!(!account_dir(&data, "222").exists());
        assert!(!account_dir(&data, "222").join(DB_FILE).exists());

        // A slot dir without an existing DB must never create project_alpha.db on disk.
        std::fs::create_dir_all(account_dir(&data, "333")).unwrap();
        let no_db_err = tg
            .list_local_message_pins(Some("333"), 7)
            .await
            .expect_err("missing DB file must fail without creating it");
        assert_eq!(no_db_err.code, "ACCOUNT_GONE");
        assert!(!account_dir(&data, "333").join(DB_FILE).exists());

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn sixteen_accounts_list_switch_cancel_and_lazy_events() {
        let dir = tree("sixteen-accounts");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        let expected: Vec<String> = (101_i64..=116).map(|id| id.to_string()).collect();

        for id in 101_i64..=116 {
            seed_ready_account(&data, &id.to_string(), id);
        }
        std::fs::create_dir_all(account_dir(&data, "pending-1")).unwrap();

        let mut slots = account_slots(&data);
        slots.sort_unstable();
        assert_eq!(slots, expected);

        tg.settings.set_active_slot("101");
        tg.settings.set("lazyAccounts", true).unwrap();
        {
            let mut net = tg.test_net.lock().unwrap();
            net.authorized = Some(true);
            net.me = Some(Me {
                id: 101,
                name: "101".into(),
                ..Default::default()
            });
        }
        tg.connect_all().await;

        let list = tg.accounts_list();
        assert_eq!(list.len(), 16);
        assert_eq!(
            list.iter().map(|a| a.user_id).collect::<Vec<_>>(),
            (101_i64..=116).collect::<Vec<_>>()
        );
        assert!(list.iter().all(|a| a.unread == 2));
        assert_eq!(tg.unread_total(), 32);
        assert_eq!(tg.publish_window_unread(0, Some("101")).await, Some(30));

        let seen = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let channel = {
            let seen = Arc::clone(&seen);
            tauri::ipc::Channel::<Vec<UiEventEnvelope>>::new(move |body| {
                if let tauri::ipc::InvokeResponseBody::Json(json) = body {
                    if let Ok(batch) = serde_json::from_str::<Vec<serde_json::Value>>(&json) {
                        for envelope in batch {
                            if let Some(account) = envelope["account"].as_str() {
                                seen.lock().unwrap().push(account.to_owned());
                            }
                        }
                    }
                }
                Ok(())
            })
        };
        tg.attach_ui(channel).await;

        {
            let inner = tg.inner.lock().await;
            assert!(inner.accounts["101"].connection.is_some());
            assert!(inner.accounts["116"].connection.is_none());
            assert!(inner.lazy.contains("116"));
            inner.accounts["101"]
                .ui
                .send(vec![UiEvent::Connection { online: true }]);
            inner.accounts["116"]
                .ui
                .send(vec![UiEvent::Connection { online: false }]);
        }
        assert_eq!(*seen.lock().unwrap(), vec!["101".to_owned()]);
        seen.lock().unwrap().clear();

        // Switching to the 16th account promotes 116 and demotes 101.
        tg.test_net.lock().unwrap().me = Some(Me {
            id: 116,
            name: "116".into(),
            ..Default::default()
        });
        let switched = tg.accounts_switch("116").await.unwrap();
        assert!(matches!(&switched, UiState::Ready { me } if me.id == 116));
        {
            let inner = tg.inner.lock().await;
            assert_eq!(inner.active, "116");
            assert!(inner.accounts["116"].connection.is_some());
            assert!(!inner.lazy.contains("116"));
            assert!(inner.accounts["101"].connection.is_none());
            assert!(inner.lazy.contains("101"));
            inner.accounts["101"]
                .ui
                .send(vec![UiEvent::Connection { online: false }]);
            inner.accounts["116"]
                .ui
                .send(vec![UiEvent::Connection { online: true }]);
        }
        assert_eq!(*seen.lock().unwrap(), vec!["116".to_owned()]);

        // Adding and cancelling a pending slot preserves all 16 accounts.
        let _ = tg.accounts_add().await.unwrap();
        let after_cancel = tg.accounts_cancel_add().await.unwrap();
        assert!(matches!(&after_cancel, UiState::Ready { me } if me.id == 116));
        assert_eq!(tg.accounts_list().len(), 16);
        assert_eq!(tg.unread_total(), 32);

        // Switch back to 101 so 116 is sleeping, then verify cached avatar reads
        // on slot 116 work directly from disk without waking 116.
        tg.test_net.lock().unwrap().me = Some(Me {
            id: 101,
            name: "101".into(),
            ..Default::default()
        });
        tg.accounts_switch("101").await.unwrap();
        let avatar_path = tg.cache_dir_for("116").join("avatars").join("7_999.jpg");
        std::fs::create_dir_all(avatar_path.parent().unwrap()).unwrap();
        std::fs::write(&avatar_path, b"jpg").unwrap();
        let served = crate::chats::avatar(&tg, Some("116"), 7, "999")
            .await
            .unwrap();
        assert_eq!(std::path::PathBuf::from(&served), avatar_path);
        {
            let inner = tg.inner.lock().await;
            assert!(
                inner.accounts["116"].connection.is_none(),
                "serving cached disk avatar must not wake sleeping slot 116"
            );
            assert!(inner.lazy.contains("116"));
        }

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn lazy_unread_cache_populates_serves_and_invalidates_cleanly() {
        let dir = tree("lazy-unread-cache");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        seed_ready_account(&data, "111", 111);
        seed_ready_account(&data, "222", 222);
        tg.settings.set_active_slot("111");
        tg.settings.set("lazyAccounts", true).unwrap();
        {
            let mut net = tg.test_net.lock().unwrap();
            net.authorized = Some(true);
            net.me = Some(Me {
                id: 111,
                name: "Alice".into(),
                ..Default::default()
            });
        }
        tg.connect_all().await;

        // First call misses lazy_unread_cache, opens 222 light DB, and populates cache.
        assert_eq!(
            tg.publish_window_unread(0, Some("111")).await,
            Some(2)
        );
        {
            let inner = tg.inner.lock().await;
            assert_eq!(inner.lazy_unread_cache.get("222").copied(), Some(2));
            assert!(!inner.lazy_unread_cache.contains_key("111"));
        }

        // Mutate 222's SQLite out-of-band: other_slots_unread must read the cached
        // value without reopening SQLite until invalidated by recompute_unread.
        {
            let db = store::open(account_dir(&data, "222").join(DB_FILE)).unwrap();
            let conn = db.lock().unwrap();
            let changed = conn
                .execute("UPDATE dialogs SET unread = 9 WHERE peer_id = 1", [])
                .unwrap();
            assert_eq!(changed, 1);
        }
        assert_eq!(
            tg.publish_window_unread(0, Some("111")).await,
            Some(2),
            "hot path should read lazy_unread_cache without reopening SQLite"
        );
        let list = tg.accounts_list();
        assert_eq!(
            list.iter().find(|a| a.slot == "222").unwrap().unread,
            2,
            "accounts_list reuses cached lazy unread when present"
        );

        // 60s sweep (recompute_unread) invalidates lazy_unread_cache and refreshes from DB.
        {
            let mut inner = tg.inner.lock().await;
            inner.unread_checked = None;
        }
        tg.recompute_unread();
        assert_eq!(
            tg.publish_window_unread(0, Some("111")).await,
            Some(9)
        );
        {
            let inner = tg.inner.lock().await;
            assert_eq!(inner.lazy_unread_cache.get("222").copied(), Some(9));
        }

        // Switching to 222 promotes it (clearing 222 from cache) and demotes 111.
        tg.test_net.lock().unwrap().me = Some(Me {
            id: 222,
            name: "Bob".into(),
            ..Default::default()
        });
        tg.accounts_switch("222").await.unwrap();
        {
            let inner = tg.inner.lock().await;
            assert!(!inner.lazy_unread_cache.contains_key("222"));
        }

        // Logging out 111 removes its cache entry.
        {
            let mut inner = tg.inner.lock().await;
            tg.forget_account(&mut inner, "111").await.unwrap();
            assert!(!inner.lazy_unread_cache.contains_key("111"));
        }

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn clear_cache_is_pinned_to_explicit_slot_and_ignores_active_slot() {
        let dir = tree("clear-cache-slot-pinned");
        let data = dir.join("data");
        let cache = dir.join("cache").join("media");
        let tg = Telegram::new(dir.join("config"), data.clone(), cache.clone());
        seed_ready_account(&data, "111", 111);
        seed_ready_account(&data, "222", 222);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "111");
            tg.ensure_account(&mut inner, "222");
            inner.active = "222".to_owned();
        }

        let dir_111 = tg.cache_dir_for("111");
        let dir_222 = tg.cache_dir_for("222");
        std::fs::create_dir_all(dir_111.join("files")).unwrap();
        std::fs::create_dir_all(dir_111.join("deleted_media").join("7")).unwrap();
        std::fs::create_dir_all(dir_222.join("files")).unwrap();
        std::fs::write(dir_111.join("files").join("evict.bin"), vec![1u8; 64]).unwrap();
        std::fs::write(dir_111.join("deleted_media").join("7").join("keep.bin"), vec![2u8; 19]).unwrap();
        std::fs::write(dir_222.join("files").join("active.bin"), vec![3u8; 128]).unwrap();

        let remaining_111 = tg.clear_cache(Some("111")).await.unwrap();
        assert_eq!(remaining_111, 0, "cleared slot has 0 clearable bytes (preserved deleted_media excluded)");
        assert_eq!(dir_size(&dir_222), 128, "active slot cache size must stay untouched");
        assert!(!dir_111.join("files").join("evict.bin").exists());
        assert!(dir_111.join("deleted_media").join("7").join("keep.bin").exists());
        assert!(dir_222.join("files").join("active.bin").is_file(), "active slot cache must stay intact");

        // Invalid slot is rejected safely without walking disk.
        assert_eq!(
            tg.clear_cache(Some("../bad")).await.unwrap_err().code,
            "SLOT_INVALID"
        );

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn local_auto_mute_rollback_can_restore_a_slot_masked_mid_save() {
        let dir = tree("hidden-local-auto-mute-rollback");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        seed_ready_account(&data, "111", 111);
        tg.with_slot_db_local(Some("111"), |conn| {
            crate::store::auto_mute::sync_policy(conn, true).map_err(UiError::internal)?;
            crate::store::auto_mute::finish_baseline(conn).map_err(UiError::internal)?;
            crate::store::auto_mute::observe(conn, 7, "channel").map_err(UiError::internal)?;
            crate::store::auto_mute::failed(conn, 7, 100, 30).map_err(UiError::internal)
        })
        .await
        .unwrap();
        let snapshot = tg
            .with_slot_db_local(Some("111"), |conn| {
                crate::store::auto_mute::sync_policy_with_snapshot(conn, false)
                    .map_err(UiError::internal)?
                    .ok_or_else(|| UiError::internal("expected a changed auto-mute policy"))
            })
            .await
            .unwrap();

        tg.security.set_pin(None, "2468").unwrap();
        tg.security
            .set_hidden_config(vec!["111".into()], None, 60, true, true)
            .unwrap();
        tg.security.lock_hidden();
        assert!(tg.security.is_slot_hidden_now("111"));
        assert_eq!(
            tg.with_slot_db_local(Some("111"), |_| Ok(()))
                .await
                .unwrap_err()
                .code,
            "ACCOUNT_GONE",
            "normal local database access must stay masked"
        );

        tg.with_slot_db_local_even_if_hidden(Some("111"), move |conn| {
            crate::store::auto_mute::restore_policy(conn, snapshot).map_err(UiError::internal)
        })
        .await
        .unwrap();
        let restored = tg
            .with_slot_db_local_even_if_hidden(Some("111"), |conn| {
                Ok((
                    crate::store::auto_mute::baseline_ready(conn).map_err(UiError::internal)?,
                    crate::store::auto_mute::due(conn, 135).map_err(UiError::internal)?,
                ))
            })
            .await
            .unwrap();
        assert_eq!(restored, (true, vec![7]));

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn evict_message_media_cache_uses_the_local_album_and_refuses_a_busy_member() {
        let dir = tree("targeted-media-cache");
        let data = dir.join("data");
        let tg = Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media"));
        seed_ready_account(&data, "111", 111);
        seed_ready_account(&data, "222", 222);
        tg.inner.lock().await.active = "222".to_owned();
        tg.with_slot_db_local(Some("111"), |conn| {
            let grouped = |peer, id| cache::MessageRow {
                grouped_id: Some("17700001111000000".to_owned()),
                ..sample_message(peer, id)
            };
            cache::save_messages(conn, &[grouped(7, 5), grouped(7, 6), grouped(8, 5)])?;
            Ok(())
        }).await.unwrap();

        let one = tg.cache_dir_for("111").join("files");
        let two = tg.cache_dir_for("222").join("files");
        std::fs::create_dir_all(&one).unwrap();
        std::fs::create_dir_all(&two).unwrap();
        for path in [one.join("7_5.mp4"), one.join("7_6.mp4"), one.join("8_5.mp4"), two.join("7_5.mp4")] {
            std::fs::write(path, b"fixture").unwrap();
        }

        let (_, writer) = tg.begin_message_cache_access(Some("111"), 7, 6).await.unwrap();
        let Err(err) = tg.evict_message_media_cache("111", 7, 5, true).await else {
            panic!("one active member blocks the whole album");
        };
        assert_eq!(err.code, "MEDIA_CACHE_BUSY");
        assert!(one.join("7_5.mp4").is_file());
        drop(writer);

        let result = tg.evict_message_media_cache("111", 7, 5, true).await.unwrap();
        assert_eq!(result.message_ids, [5, 6]);
        assert_eq!(result.removed_files, 2);
        assert_eq!(result.failed_paths, 0);
        assert!(one.join("8_5.mp4").is_file());
        assert!(two.join("7_5.mp4").is_file());
        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn concurrent_logout_coalesces_without_cursor_and_handles_cancelled_waiter() {
        let dir = tree("logout-coalesce-cancel");
        let data = dir.join("data");
        let tg = Arc::new(Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media")));
        seed_ready_account(&data, "222", 222);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "222");
            inner.active = "222".to_owned();
        }

        // 1. Two concurrent logouts on the same slot without a cursor coalesce to 1 revoke.
        let parked = Arc::new(tokio::sync::Notify::new());
        let resume = Arc::new(tokio::sync::Notify::new());
        tg.test_net.lock().unwrap().sign_out_gate = Some(SignOutGate {
            slot: "222".to_owned(),
            parked: Arc::clone(&parked),
            resume: Arc::clone(&resume),
        });

        let tg1 = Arc::clone(&tg);
        let h1 = tokio::spawn(async move { tg1.accounts_logout("222").await });
        parked.notified().await;
        assert!(tg.is_logging_out("222"));
        assert_eq!(
            tg.handles_for("222").await.err().unwrap().code,
            "ACCOUNT_GONE",
            "a fresh account checkout must not race an in-progress logout"
        );

        let tg2 = Arc::clone(&tg);
        let h2 = tokio::spawn(async move { tg2.accounts_logout("222").await });
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(tg.is_logging_out("222"));

        resume.notify_waiters();
        h1.await.unwrap().unwrap();
        h2.await.unwrap().unwrap();
        assert!(!account_dir(&data, "222").exists());
        assert!(!tg.is_logging_out("222"));
        assert_eq!(
            tg.test_net
                .lock()
                .unwrap()
                .sign_out_attempts
                .iter()
                .filter(|(slot, _)| slot == "222")
                .count(),
            1,
            "coalesced logout must run remote sign-out only once"
        );

        // 2. Cancelling a coalesced waiter must NEVER clear the active logout marker.
        seed_ready_account(&data, "333", 333);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "333");
        }
        let parked2 = Arc::new(tokio::sync::Notify::new());
        let resume2 = Arc::new(tokio::sync::Notify::new());
        tg.test_net.lock().unwrap().sign_out_gate = Some(SignOutGate {
            slot: "333".to_owned(),
            parked: Arc::clone(&parked2),
            resume: Arc::clone(&resume2),
        });
        let tg_lead = Arc::clone(&tg);
        let lead = tokio::spawn(async move { tg_lead.accounts_logout("333").await });
        parked2.notified().await;

        let tg_wait = Arc::clone(&tg);
        let waiter = tokio::spawn(async move { tg_wait.accounts_logout("333").await });
        tokio::time::sleep(Duration::from_millis(20)).await;
        waiter.abort();
        let _ = waiter.await;
        assert!(
            tg.is_logging_out("333"),
            "aborting a coalesced waiter must keep the active logout marker intact"
        );

        resume2.notify_waiters();
        lead.await.unwrap().unwrap();
        assert!(!account_dir(&data, "333").exists());
        assert!(!tg.is_logging_out("333"));

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn logout_aborts_local_erase_when_generation_changes_with_or_without_auth_key() {
        let dir = tree("logout-gen-change");
        let data = dir.join("data");
        let tg = Arc::new(Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media")));

        // Case A: Slot with auth key paused in revoke_remote while generation bumps.
        seed_ready_account(&data, "222", 222);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "222");
        }
        let parked = Arc::new(tokio::sync::Notify::new());
        let resume = Arc::new(tokio::sync::Notify::new());
        tg.test_net.lock().unwrap().sign_out_gate = Some(SignOutGate {
            slot: "222".to_owned(),
            parked: Arc::clone(&parked),
            resume: Arc::clone(&resume),
        });
        let tg1 = Arc::clone(&tg);
        let h1 = tokio::spawn(async move { tg1.accounts_logout("222").await });
        parked.notified().await;

        // Simulate re-adopt/bump while revoke_remote is in flight.
        {
            let _inner = tg.inner.lock().await;
            tg.bump_lifecycle("222");
        }
        assert!(!tg.is_logging_out("222"), "new generation is not logging out");
        resume.notify_waiters();
        h1.await.unwrap().unwrap();
        assert!(account_dir(&data, "222").exists(), "new generation directory must survive");

        // Case B: Slot WITHOUT auth key (revoke_remote returns None) paused on cursor.
        let slot_no_auth = "444";
        let no_auth_dir = account_dir(&data, slot_no_auth);
        std::fs::create_dir_all(&no_auth_dir).unwrap();
        let h_no_auth = tg.test_seed_connected_slot(slot_no_auth, 444).await;
        let cursor_arc = tg
            .get_or_init_dialog_cursor(slot_no_auth, h_no_auth.generation, true, |gen_id| DialogCursor {
                state: DialogCursorState::Active {
                    iter: Box::new(h_no_auth.client.iter_dialogs()),
                    seen: Default::default(),
                    start_revs: Default::default(),
                    preserve_removed: false,
                    unlimited_pins: false,
                },
                loaded: 0,
                generation: gen_id,
            })
            .unwrap();
        let cursor_guard = cursor_arc.lock().await;
        let tg2 = Arc::clone(&tg);
        let h2 = tokio::spawn(async move { tg2.accounts_logout("444").await });
        tokio::time::sleep(Duration::from_millis(30)).await;
        {
            let _inner = tg.inner.lock().await;
            tg.bump_lifecycle(slot_no_auth);
        }
        drop(cursor_guard);
        h2.await.unwrap().unwrap();
        assert!(no_auth_dir.exists(), "generation guard must protect auth-key-less slot too");

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn logout_erase_failed_retry_readd_and_second_slot_independence() {
        let dir = tree("logout-erase-retry-indep");
        let data = dir.join("data");
        let tg = Arc::new(Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media")));
        seed_ready_account(&data, "111", 111);
        seed_ready_account(&data, "222", 222);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "111");
            tg.ensure_account(&mut inner, "222");
            inner.active = "111".to_owned();
        }

        // 1. Independence: slot 111 parked in revoke_remote does not block slot 222 logout.
        let parked = Arc::new(tokio::sync::Notify::new());
        let resume = Arc::new(tokio::sync::Notify::new());
        tg.test_net.lock().unwrap().sign_out_gate = Some(SignOutGate {
            slot: "111".to_owned(),
            parked: Arc::clone(&parked),
            resume: Arc::clone(&resume),
        });
        let tg_111 = Arc::clone(&tg);
        let h_111 = tokio::spawn(async move { tg_111.accounts_logout("111").await });
        parked.notified().await;

        tg.accounts_logout("222").await.unwrap();
        assert!(!account_dir(&data, "222").exists(), "second slot logs out independently");
        resume.notify_waiters();
        h_111.await.unwrap().unwrap();
        assert!(!account_dir(&data, "111").exists());

        // 2. Re-add of same ID after logout works cleanly with a new generation.
        seed_ready_account(&data, "pending-1", 222);
        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "pending-1");
            inner.adding = Some("pending-1".to_owned());
        }
        tg.adopt_pending(222, "Bob Readded", None, None, None).await.unwrap();
        assert!(account_dir(&data, "222").exists());
        assert!(!tg.is_logging_out("222"));

        // 3. ERASE_FAILED keeps record retryable and clears logging_out marker; retry succeeds.
        #[cfg(windows)]
        {
            let locked_db = store::open(account_dir(&data, "222").join(DB_FILE)).unwrap();
            let Err(err) = tg.accounts_logout("222").await else {
                panic!("locked file should fail erase");
            };
            assert_eq!(err.code, "ERASE_FAILED");
            assert!(!tg.is_logging_out("222"), "guard must clear marker even on ERASE_FAILED");
            assert!(tg.inner.lock().await.accounts.contains_key("222"), "record stays retryable");

            drop(locked_db);
        }
        tg.accounts_logout("222").await.unwrap();
        assert!(!account_dir(&data, "222").exists());
        assert!(!tg.is_logging_out("222"));

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn local_db_locks_weak_map_bounds_burst_and_ignores_unregistered_probes() {
        let dir = tree("weak-db-locks");
        let data = dir.join("data");
        let tg = Arc::new(Telegram::new(dir.join("config"), data.clone(), dir.join("cache").join("media")));

        // 1. Probing unregistered slots must leave local_db_locks untouched.
        for i in 0..20 {
            let slot = format!("unregistered-{i}");
            let err = tg
                .list_local_message_pins(Some(&slot), 7)
                .await
                .expect_err("unregistered slot must fail closed");
            assert_eq!(err.code, "ACCOUNT_GONE");
        }
        assert_eq!(
            tg.local_db_locks.lock().unwrap().len(),
            0,
            "probing unregistered slots must not insert into local_db_locks"
        );

        // 2. Burst of unique slots keeps len and capacity bounded via Weak pruning + shrink_to_fit.
        for i in 0..150 {
            let guard = tg.lock_slot_db(&format!("burst-{i}")).await;
            drop(guard);
        }
        // One more call prunes all 150 expired Weak entries and shrinks capacity.
        let _probe = tg.lock_slot_db("burst-final").await;
        drop(_probe);
        {
            let locks = tg.local_db_locks.lock().unwrap();
            assert!(locks.len() <= 1, "expired Weak entries must be pruned: len={}", locks.len());
            assert!(
                locks.capacity() <= 32,
                "capacity must shrink back down: cap={}",
                locks.capacity()
            );
        }

        // 3. Active guard + waiter share the exact same Arc<Mutex<()>> and serialize strictly.
        let entered = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let first_guard = tg.lock_slot_db("111").await;
        let tg_waiter = Arc::clone(&tg);
        let entered_clone = Arc::clone(&entered);
        let waiter = tokio::spawn(async move {
            let _second_guard = tg_waiter.lock_slot_db("111").await;
            entered_clone.store(true, std::sync::atomic::Ordering::SeqCst);
        });
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(
            !entered.load(std::sync::atomic::Ordering::SeqCst),
            "waiter must remain blocked while first_guard is held"
        );
        drop(first_guard);
        waiter.await.unwrap();
        assert!(
            entered.load(std::sync::atomic::Ordering::SeqCst),
            "waiter proceeds after first_guard drops"
        );

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn managed_task_stop_waits_for_inner_drop() {
        let guard = Arc::new(());
        let held = Arc::clone(&guard);
        let task = spawn_managed("test-managed-stop", async move {
            let _keep_alive = held;
            loop {
                tokio::time::sleep(Duration::from_secs(60)).await;
            }
        });
        tokio::time::sleep(Duration::from_millis(15)).await;
        assert_eq!(Arc::strong_count(&guard), 2);
        task.stop().await;
        assert_eq!(
            Arc::strong_count(&guard),
            1,
            "stop().await must return only after the inner future dropped all captured handles"
        );
    }

    #[test]
    fn copy_dir_files_staged_copies_and_cleans_up() {
        let dir = tree("staged-copy");
        let accounts = dir.join("accounts");
        let from = accounts.join("0");
        let to = accounts.join("123456");
        std::fs::create_dir_all(&from).unwrap();
        std::fs::write(from.join("project_alpha.db"), b"db-bytes").unwrap();
        std::fs::write(from.join("project_alpha.db-wal"), b"wal-bytes").unwrap();
        std::fs::write(from.join("project_alpha.db-shm"), b"shm-bytes").unwrap();

        copy_dir_files_staged(&from, &to).unwrap();

        assert_eq!(std::fs::read(to.join("project_alpha.db")).unwrap(), b"db-bytes");
        assert_eq!(std::fs::read(to.join("project_alpha.db-wal")).unwrap(), b"wal-bytes");
        assert_eq!(std::fs::read(to.join("project_alpha.db-shm")).unwrap(), b"shm-bytes");
        assert!(!from.exists());
        let leftovers: Vec<_> = std::fs::read_dir(&accounts)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().contains("adopting"))
            .collect();
        assert!(leftovers.is_empty(), "no .adopting staging dir may remain");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn move_account_dir_moves_directory_cleanly() {
        let dir = tree("move-account-dir");
        let from = dir.join("accounts").join("0");
        let to = dir.join("accounts").join("999");
        std::fs::create_dir_all(&from).unwrap();
        std::fs::write(from.join("project_alpha.db"), b"session-data").unwrap();

        move_account_dir(&from, &to).await.unwrap();

        assert!(!from.exists());
        assert_eq!(std::fs::read(to.join("project_alpha.db")).unwrap(), b"session-data");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn stale_route_slots_handles_empty_and_mixed_connections() {
        let dir = tree("stale-route-slots");
        let cfg = dir.join("cfg");
        let data = dir.join("data");
        let cache = dir.join("cache");
        std::fs::create_dir_all(&cfg).unwrap();
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(&cache).unwrap();

        let tg = Accounts::new(cfg, data, cache);
        {
            let inner = tg.inner.lock().await;
            assert!(tg.stale_route_slots(&inner, "proxy:0:p1").is_empty());
        }
        assert!(!tg.sync_route_if_drifted().await);

        let keys = ApiKeys {
            api_id: 1,
            api_hash: "0123456789abcdef0123456789abcdef".into(),
        };
        let build_conn = |_slot: &str, sig: &str| {
            let db = store::open(":memory:").unwrap();
            let session = Arc::new(SqliteSession::load(Arc::clone(&db)).unwrap());
            let SenderPool { runner, handle, .. } =
                SenderPool::with_configuration(Arc::clone(&session), keys.api_id, ConnectionParams::default());
            Connection {
                client: Client::new(handle),
                media_client: None,
                media_pool_task: None,
                session,
                db,
                pool_task: async_runtime::spawn(runner.run()),
                updates: None,
                update_task: None,
                me: None,
                online: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                update_alive: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                auth_probe_at: None,
                generation: 1,
                proxy_url: None,
                route_sig: sig.to_owned(),
            }
        };

        {
            let mut inner = tg.inner.lock().await;
            tg.ensure_account(&mut inner, "1").connection = Some(build_conn("1", "direct:1:"));
            tg.ensure_account(&mut inner, "2").connection = Some(build_conn("2", "proxy:0:p1"));
            let stale = tg.stale_route_slots(&inner, "proxy:0:p1");
            assert_eq!(stale, vec!["1".to_string()]);
            tg.disconnect(&mut inner, "1").await;
            tg.disconnect(&mut inner, "2").await;
        }

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn auto_rotation_never_reenables_disabled_proxy() {
        let dir = tree("auto-rotate-disabled-proxy");
        let cfg = dir.join("cfg");
        let data = dir.join("data");
        let cache = dir.join("cache");
        std::fs::create_dir_all(&cfg).unwrap();
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(&cache).unwrap();

        let tg = Accounts::new(cfg, data, cache);
        tg.settings
            .save_proxy(crate::net::proxy_store::ProxyEntry {
                id: "p1".into(),
                label: "P1".into(),
                kind: crate::net::proxy_store::ProxyKind::Socks5,
                host: "127.0.0.1".into(),
                port: 1080,
                last_ping_ms: Some(15),
                last_checked_at: Some(9_999_999_999),
                ..Default::default()
            })
            .unwrap();
        tg.settings
            .save_proxy(crate::net::proxy_store::ProxyEntry {
                id: "p2".into(),
                label: "P2".into(),
                kind: crate::net::proxy_store::ProxyKind::Socks5,
                host: "127.0.0.1".into(),
                port: 1081,
                last_ping_ms: Some(25),
                last_checked_at: Some(9_999_999_999),
                ..Default::default()
            })
            .unwrap();
        tg.settings.select_proxy(Some("p2")).unwrap();
        tg.settings.set_proxy_enabled(false).unwrap();
        tg.settings.set_net_advanced(0, "", 0, false, true, 10).unwrap();

        assert!(!tg.try_auto_rotate_proxy().await);
        let after = tg.settings.get();
        assert!(!after.proxy_enabled);
        assert_eq!(after.active_proxy_id.as_deref(), Some("p2"));

        drop(tg);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn partial_name_requires_exact_components() {
        let matches = |name: &str| is_our_partial_name(std::ffi::OsStr::new(name));
        for name in ["42.7.9.part", "8.12345.1.jpg.part", "-42.7.9.Mp4.part"] {
            assert!(matches(name), "{name}");
        }
        for name in [
            "42.7.part",
            "42.notes.7.9.part",
            "42.7.9.jpg.extra.part",
            "42..7.9.part",
            "42.7.9.a-b.part",
            "42.7.9.abcdefghi.part",
            "msg.7.9.jpg.part",
            "42.+7.9.jpg.part",
            "42.7.x.jpg.part",
            "42.4294967296.9.part",
            "42.7.18446744073709551616.part",
            "42.7.9.partial",
        ] {
            assert!(!matches(name), "{name}");
        }
    }

    #[test]
    fn should_switch_proxy_applies_hysteresis_unless_forced_or_dead() {
        // Active proxy missing/disabled/unreachable -> always switch.
        assert!(should_switch_proxy(None, 120, false));
        assert!(should_switch_proxy(None, 120, true));

        // Force switches on any strictly lower RTT.
        assert!(should_switch_proxy(Some(100), 99, true));
        assert!(!should_switch_proxy(Some(100), 100, true));

        // Auto-rotation requires >30ms AND >30% improvement.
        assert!(!should_switch_proxy(Some(100), 99, false));
        assert!(!should_switch_proxy(Some(100), 70, false));
        assert!(!should_switch_proxy(Some(40), 15, false)); // <30ms gain despite >30%
        assert!(!should_switch_proxy(Some(1000), 950, false)); // <30% gain despite >30ms
        assert!(should_switch_proxy(Some(100), 69, false));
        assert!(should_switch_proxy(Some(200), 100, false));
    }

    #[test]
    fn qr_svg_strips_xml_declaration_and_starts_with_svg() {
        let svg = qr_svg("tg://login?token=abcDEF123").expect("qr_svg");
        assert!(svg.starts_with("<svg"), "expected bare <svg>, got: {}", &svg[..svg.len().min(64)]);
        assert!(svg.contains("xmlns=\"http://www.w3.org/2000/svg\""));
        assert!(svg.trim_end().ends_with("</svg>"));
    }

    #[test]
    fn subscription_refresh_gen_shares_state_across_increment_and_check() {
        let sub = format!("sub-gen-test-{}", std::process::id());
        let g1 = Telegram::next_subscription_refresh_gen(&sub);
        assert!(Telegram::is_latest_subscription_refresh_gen(&sub, g1));
        let g2 = Telegram::next_subscription_refresh_gen(&sub);
        assert!(!Telegram::is_latest_subscription_refresh_gen(&sub, g1));
        assert!(Telegram::is_latest_subscription_refresh_gen(&sub, g2));
    }

    #[tokio::test]
    async fn subscription_refresh_fails_closed_when_network_blocked() {
        let dir = tree("sub-refresh-fail-closed");
        let config = dir.join("config");
        std::fs::create_dir_all(&config).unwrap();
        std::fs::write(config.join("settings.json"), b"{corrupt").unwrap();
        let tg = Telegram::new(config, dir.join("data"), dir.join("cache"));
        assert!(!tg.settings.network_allowed());
        let err_by_id = tg.refresh_subscription_by_id("sub-1").await.unwrap_err();
        assert_eq!(err_by_id.code, "NETWORK_BLOCKED");
        let err_due = tg.refresh_due_subscriptions(true).await.unwrap_err();
        assert_eq!(err_due.code, "NETWORK_BLOCKED");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn render_username_qr_validates_inputs_and_returns_bare_svg() {
        let svg = render_username_qr("@project_alpha", Some("#112233"), Some("#ffffff")).unwrap();
        assert!(svg.starts_with("<svg"));
        assert!(!svg.contains("<?xml"));
        assert!(svg.contains("#112233"));

        assert_eq!(render_username_qr("ab", None, None).unwrap_err().code, "INVALID_USERNAME");
        assert_eq!(render_username_qr("bad user!", None, None).unwrap_err().code, "INVALID_USERNAME");
        assert_eq!(render_username_qr("bad/path", None, None).unwrap_err().code, "INVALID_USERNAME");
        assert_eq!(
            render_username_qr("valid_user", Some("red"), None).unwrap_err().code,
            "INVALID_COLOR"
        );
        assert_eq!(
            render_username_qr("valid_user", Some("#123456"), Some("#fff")).unwrap_err().code,
            "INVALID_COLOR"
        );
    }

    #[test]
    fn dir_size_excludes_preserved_deleted_media() {
        let dir = tree("size-excl-deleted");
        let media = dir.join("media");
        std::fs::create_dir_all(media.join("files")).unwrap();
        std::fs::create_dir_all(media.join("deleted_media").join("7")).unwrap();
        std::fs::write(media.join("files").join("1_2.mp4"), b"123456").unwrap();
        std::fs::write(media.join("deleted_media").join("7").join("9.jpg"), b"0123456789").unwrap();
        assert_eq!(dir_size(&media), 6);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_slots_ignores_migrating_and_invalid_directories() {
        let dir = tree("slots-filter");
        let data = dir.join("data");
        let accounts = data.join(ACCOUNTS_DIR);
        std::fs::create_dir_all(accounts.join("1930060042")).unwrap();
        std::fs::create_dir_all(accounts.join(".migrating-1930060042")).unwrap();
        std::fs::create_dir_all(accounts.join(".migrating-5692915363")).unwrap();
        std::fs::create_dir_all(accounts.join("pending-1")).unwrap();
        let mut slots = account_slots(&data);
        slots.sort();
        assert_eq!(slots, vec!["1930060042".to_string()]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
