//! Floating circular Picture-in-Picture window (`"round-pip"`) for round video notes.
//!
//! The `"round-pip"` window runs with minimal capabilities (no Telegram IPC,
//! no opener, no HTTP, no autostart) and communicates with `"main"` strictly
//! through `"round:session"` and `"round:command"` events.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use parking_lot::{Mutex, MutexGuard};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder};

use crate::error::UiError;

pub const ROUND_WINDOW_LABEL: &str = "round-pip";
pub const EVENT_ROUND_SESSION: &str = "round:session";
pub const EVENT_ROUND_COMMAND: &str = "round:command";

pub const MIN_SCALE: u32 = 100;
pub const MAX_SCALE: u32 = 200;
pub const DEFAULT_SCALE: u32 = 100;
pub const BASE_DIAMETER_PX: f64 = 220.0;
const FILE_NAME: &str = "round_window.json";
const DEFAULT_MARGIN_PX: i32 = 24;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RoundWindowGeometry {
    pub x: Option<i32>,
    pub y: Option<i32>,
    pub scale: u32,
}

impl Default for RoundWindowGeometry {
    fn default() -> Self {
        Self {
            x: None,
            y: None,
            scale: DEFAULT_SCALE,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MonitorWorkArea {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

fn default_volume() -> f64 {
    1.0
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RoundWindowSession {
    #[serde(default)]
    pub session_id: Option<String>,
    pub peer_id: i64,
    pub message_id: i32,
    pub slot: Option<String>,
    pub src: String,
    pub title: String,
    pub playing: bool,
    pub muted: bool,
    #[serde(default = "default_volume")]
    pub volume: f64,
    pub position_sec: f64,
    pub duration_sec: f64,
    pub playback_rate: f64,
    pub scale: u32,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RoundWindowCommand {
    pub command: String,
    pub value: Option<f64>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub slot: Option<String>,
}

struct GeometrySave {
    path: PathBuf,
    geometry: RoundWindowGeometry,
    revision: u64,
    written: Arc<Mutex<u64>>,
}

impl GeometrySave {
    fn write(self) {
        let mut written = self.written.lock();
        if self.revision > *written {
            // Advance watermark before attempting I/O so an older queued save
            // cannot overwrite a newer revision if the newer write fails.
            *written = self.revision;
            if let Err(err) = save_geometry(&self.path, &self.geometry) {
                tracing::warn!(error = %err, "round_window geometry save failed");
            }
        }
    }
}

pub struct RoundWindowState {
    save_revision: AtomicU64,
    written_revision: Arc<Mutex<u64>>,
    path: PathBuf,
    geometry: Mutex<RoundWindowGeometry>,
    latest_session: Mutex<Option<RoundWindowSession>>,
    lifecycle: Mutex<()>,
    lifecycle_epoch: AtomicU64,
    closing: AtomicBool,
    destroyed_notify: Arc<tokio::sync::Notify>,
    applied_capture_mode: Mutex<Option<u8>>,
}

impl RoundWindowState {
    pub fn new(config_dir: PathBuf) -> Self {
        let path = config_dir.join(FILE_NAME);
        let geometry = load_geometry(&path);
        Self {
            path,
            geometry: Mutex::new(geometry),
            save_revision: AtomicU64::new(0),
            written_revision: Arc::new(Mutex::new(0)),
            latest_session: Mutex::new(None),
            lifecycle: Mutex::new(()),
            lifecycle_epoch: AtomicU64::new(0),
            closing: AtomicBool::new(false),
            destroyed_notify: Arc::new(tokio::sync::Notify::new()),
            applied_capture_mode: Mutex::new(None),
        }
    }

    pub fn is_closing(&self) -> bool {
        self.closing.load(Ordering::Acquire)
    }

    pub fn set_closing(&self, closing: bool) {
        self.closing.store(closing, Ordering::Release);
        if !closing {
            self.destroyed_notify.notify_waiters();
        }
    }

    fn request_close<E>(&self, close: impl FnOnce() -> Result<(), E>) -> Result<(), E> {
        // Destruction may be reported before close() returns. Set the flag
        // first so that the callback always has the final say on success.
        if self.closing.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        if let Err(error) = close() {
            self.set_closing(false);
            return Err(error);
        }
        Ok(())
    }

    pub fn on_window_destroyed(&self) {
        self.set_closing(false);
    }

    pub async fn wait_until_not_closing(&self, deadline: tokio::time::Instant) -> bool {
        loop {
            let notified = self.destroyed_notify.notified();
            if !self.is_closing() {
                return true;
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                return !self.is_closing();
            }
        }
    }

    pub fn current_lifecycle_epoch(&self) -> u64 {
        self.lifecycle_epoch.load(Ordering::Acquire)
    }

    pub fn bump_lifecycle_epoch(&self) -> u64 {
        self.lifecycle_epoch.fetch_add(1, Ordering::AcqRel) + 1
    }

    pub fn lock_lifecycle(&self) -> MutexGuard<'_, ()> {
        self.lifecycle.lock()
    }

    pub fn geometry(&self) -> RoundWindowGeometry {
        *self.lock_geometry()
    }

    pub fn set_geometry(&self, x: Option<i32>, y: Option<i32>, scale: u32) -> RoundWindowGeometry {
        let next = self.set_geometry_in_memory(x, y, scale);
        self.persist_geometry();
        next
    }

    /// Updates geometry in memory without blocking on disk I/O.
    pub fn set_geometry_in_memory(
        &self,
        x: Option<i32>,
        y: Option<i32>,
        scale: u32,
    ) -> RoundWindowGeometry {
        let next = RoundWindowGeometry {
            x,
            y,
            scale: clamp_scale(scale),
        };
        let mut guard = self.lock_geometry();
        *guard = next;
        next
    }

    pub fn set_position(&self, x: i32, y: i32) -> RoundWindowGeometry {
        let next = self.update_position_in_memory(x, y);
        self.persist_geometry();
        next
    }

    /// Updates the in-memory position during window dragging without writing
    /// to disk on every `Moved` event.
    pub fn update_position_in_memory(&self, x: i32, y: i32) -> RoundWindowGeometry {
        let mut guard = self.lock_geometry();
        guard.x = Some(x);
        guard.y = Some(y);
        *guard
    }

    /// Returns a cloned `(path, geometry)` pair so callers can write it on a
    /// blocking worker without holding the state mutex or UI thread.
    pub fn persistence_snapshot(&self) -> (PathBuf, RoundWindowGeometry) {
        (self.path.clone(), *self.lock_geometry())
    }

    fn geometry_save(&self) -> GeometrySave {
        let geometry = self.lock_geometry();
        GeometrySave {
            path: self.path.clone(),
            geometry: *geometry,
            revision: self.save_revision.fetch_add(1, Ordering::Relaxed) + 1,
            written: Arc::clone(&self.written_revision),
        }
    }

    /// Persists the current in-memory geometry to disk synchronously.
    pub fn persist_geometry(&self) {
        self.geometry_save().write();
    }

    /// Persists the current in-memory geometry to disk on the blocking pool.
    pub fn persist_geometry_async(&self) {
        spawn_save_geometry(self.geometry_save());
    }

    pub fn set_latest_session(&self, session: Option<RoundWindowSession>) {
        *self.latest_session.lock() = session;
    }

    pub fn latest_session(&self) -> Option<RoundWindowSession> {
        self.latest_session.lock().clone()
    }

    fn lock_geometry(&self) -> MutexGuard<'_, RoundWindowGeometry> {
        self.geometry.lock()
    }
}

pub fn clamp_scale(scale: u32) -> u32 {
    scale.clamp(MIN_SCALE, MAX_SCALE)
}

pub fn window_diameter_for_scale(scale: u32) -> i32 {
    let clamped = clamp_scale(scale);
    (BASE_DIAMETER_PX * (clamped as f64) / 100.0).round() as i32
}

pub fn physical_diameter_for_scale(scale: u32, scale_factor: f64) -> i32 {
    let sf = if scale_factor.is_finite() && scale_factor > 0.0 {
        scale_factor
    } else {
        1.0
    };
    (window_diameter_for_scale(scale) as f64 * sf).round().max(1.0) as i32
}

pub fn clamp_to_work_area(x: i32, y: i32, size: i32, area: MonitorWorkArea) -> (i32, i32) {
    let min_x = area.x;
    let min_y = area.y;
    let max_x = area.x + (area.width - size).max(0);
    let max_y = area.y + (area.height - size).max(0);
    (x.clamp(min_x, max_x), y.clamp(min_y, max_y))
}

/// Clamps a physical virtual-desktop `(x, y)` coordinate against `monitor`'s
/// physical work area (or the resolved monitor for that coordinate when
/// `monitor` is unavailable).
pub fn clamp_physical_position(
    app: &tauri::AppHandle,
    monitor: Option<tauri::Monitor>,
    physical_x: i32,
    physical_y: i32,
    scale: u32,
) -> (i32, i32) {
    let (area, sf) = monitor
        .as_ref()
        .map(|m| (monitor_to_work_area(m), monitor_scale_factor(m)))
        .unwrap_or_else(|| resolve_work_area(app, Some(physical_x), Some(physical_y)));
    let max_fit = area.width.min(area.height).max(120);
    let size = physical_diameter_for_scale(scale, sf).min(max_fit);
    clamp_to_work_area(physical_x, physical_y, size, area)
}

fn apply_capture_protection(
    app: &tauri::AppHandle,
    win: &tauri::WebviewWindow,
    is_new_window: bool,
) -> Result<(), UiError> {
    #[cfg(windows)]
    {
        let tg = app.try_state::<crate::tg::Telegram>().ok_or_else(|| {
            UiError::new("ROUND_WINDOW_OPEN_FAILED", "Capture settings unavailable")
        })?;
        let mode = tg.settings.snapshot().capture_protection;
        let prev_mode = app
            .try_state::<RoundWindowState>()
            .and_then(|s| *s.applied_capture_mode.lock());
        if !is_new_window && prev_mode == Some(mode) {
            return Ok(());
        }
        if mode > 0 || prev_mode.is_some_and(|m| m > 0) {
            if mode > 0 {
                // The caller handles destruction exactly once for all open failures.
                win.hide()
                    .map_err(|err| UiError::new("ROUND_WINDOW_OPEN_FAILED", err.to_string()))?;
            }
            let hwnd = win
                .hwnd()
                .map_err(|e| UiError::new("ROUND_WINDOW_OPEN_FAILED", e.to_string()))?;
            crate::windows_shell::set_capture_protection(hwnd, mode)
                .map_err(|e| UiError::new("ROUND_WINDOW_OPEN_FAILED", e.to_string()))?;
        }
        if let Some(state) = app.try_state::<RoundWindowState>() {
            *state.applied_capture_mode.lock() = Some(mode);
        }
    }
    #[cfg(not(windows))]
    let _ = (app, win, is_new_window);
    Ok(())
}

fn cleanup_open_error<E: std::fmt::Display>(
    open_err: UiError,
    destroy: impl FnOnce() -> Result<(), E>,
) -> UiError {
    match destroy() {
        Ok(()) => open_err,
        Err(err) => UiError::new(
            "ROUND_WINDOW_CLEANUP_FAILED",
            format!("{}; destroy failed: {err}", open_err.message),
        ),
    }
}

fn open_or_update_in_memory(
    app: &tauri::AppHandle,
    scale: u32,
) -> Result<Option<GeometrySave>, UiError> {
    if app.get_webview_window("main").is_none() {
        return Ok(None);
    }
    let clamped_scale = clamp_scale(scale);
    let saved = app
        .try_state::<RoundWindowState>()
        .map(|s| s.geometry())
        .unwrap_or_default();

    let (area, sf) = resolve_work_area(app, saved.x, saved.y);
    let max_fit_phys = area.width.min(area.height).max(120);
    let phys_size = physical_diameter_for_scale(clamped_scale, sf).min(max_fit_phys);
    let logical_size = (phys_size as f64 / sf).round().max(1.0);
    let margin_phys = (DEFAULT_MARGIN_PX as f64 * sf).round() as i32;

    let (default_x, default_y) = (
        area.x + area.width - phys_size - margin_phys,
        area.y + area.height - phys_size - margin_phys,
    );
    let (target_x, target_y) = clamp_to_work_area(
        saved.x.unwrap_or(default_x),
        saved.y.unwrap_or(default_y),
        phys_size,
        area,
    );

    if let Some(win) = app.get_webview_window(ROUND_WINDOW_LABEL) {
        if app
            .try_state::<RoundWindowState>()
            .is_some_and(|state| state.is_closing())
        {
            return Err(UiError::new(
                "ROUND_WINDOW_CLOSING",
                "round window is still closing",
            ));
        }
        let _ = win.set_position(PhysicalPosition::new(target_x, target_y));
        let _ = win.set_size(PhysicalSize::new(phys_size as u32, phys_size as u32));
        if let Err(err) = apply_capture_protection(app, &win, false)
            .and_then(|()| win.show().map_err(|e| UiError::new("ROUND_WINDOW_OPEN_FAILED", e.to_string())))
        {
            return Err(cleanup_open_error(err, || win.destroy()));
        }
        let to_persist = app.try_state::<RoundWindowState>().map(|state| {
            state.set_geometry_in_memory(Some(target_x), Some(target_y), clamped_scale);
            state.geometry_save()
        });
        return Ok(to_persist);
    }

    if let Some(state) = app.try_state::<RoundWindowState>() {
        state.set_closing(false);
    }
    let win = WebviewWindowBuilder::new(
        app,
        ROUND_WINDOW_LABEL,
        WebviewUrl::App("index.html?window=round-pip".into()),
    )
    .title("project_alpha — Кружок")
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .focused(false)
    .shadow(false)
    .visible(false)
    .inner_size(logical_size, logical_size)
    .position(target_x as f64 / sf, target_y as f64 / sf);
    #[cfg(windows)]
    let win = {
        let browser_args = app
            .config()
            .app
            .windows
            .iter()
            .find(|w| w.label == "main")
            .or_else(|| app.config().app.windows.first())
            .and_then(|w| w.additional_browser_args.as_deref())
            .unwrap_or("--autoplay-policy=no-user-gesture-required");
        win.additional_browser_args(browser_args)
    };
    let win = win
    .build()
    .map_err(|e| UiError::new("ROUND_WINDOW_OPEN_FAILED", e.to_string()))?;
    crate::webview::attach_permission_guard(&win);
    let _ = win.set_position(PhysicalPosition::new(target_x, target_y));
    let _ = win.set_size(PhysicalSize::new(phys_size as u32, phys_size as u32));
    if let Err(err) = apply_capture_protection(app, &win, true)
        .and_then(|()| win.show().map_err(|e| UiError::new("ROUND_WINDOW_OPEN_FAILED", e.to_string())))
    {
        return Err(cleanup_open_error(err, || win.destroy()));
    }

    let to_persist = app.try_state::<RoundWindowState>().map(|state| {
        state.set_geometry_in_memory(Some(target_x), Some(target_y), clamped_scale);
        state.geometry_save()
    });
    Ok(to_persist)
}

/// Opens `"round-pip"` or updates its size/position and shows it without
/// stealing keyboard focus from `"main"`, persisting geometry on the blocking
/// pool so the UI thread never blocks on disk I/O.
pub fn open_or_update(app: &tauri::AppHandle, scale: u32) -> Result<(), UiError> {
    let save = {
        let state = app.try_state::<RoundWindowState>();
        let _guard = state.as_deref().map(|s| s.lock_lifecycle());
        open_or_update_in_memory(app, scale)?
    };
    if let Some(save) = save {
        spawn_save_geometry(save);
    }
    Ok(())
}

/// Async variant of [`open_or_update`] for async Tauri commands: dispatches
/// lifecycle + Win32 window work onto the main UI thread (preventing a lock-order
/// deadlock with UI-thread `close_sync`), then awaits `save_geometry` off the UI thread.
pub async fn open_or_update_async(app: &tauri::AppHandle, scale: u32) -> Result<(), UiError> {
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<Option<GeometrySave>, UiError>>();
    let app_handle = app.clone();
    app.run_on_main_thread(move || {
        let res = {
            let state = app_handle.try_state::<RoundWindowState>();
            let _guard = state.as_deref().map(|s| s.lock_lifecycle());
            open_or_update_in_memory(&app_handle, scale)
        };
        let _ = tx.send(res);
    })
    .map_err(UiError::internal)?;
    let save = rx.await.map_err(UiError::internal)??;
    if let Some(save) = save {
        persist_geometry_blocking(save).await;
    }
    Ok(())
}

fn close_in_memory(app: &tauri::AppHandle) -> Result<Option<GeometrySave>, UiError> {
    let Some(win) = app.get_webview_window(ROUND_WINDOW_LABEL) else {
        return Ok(None);
    };

    let mut to_persist = None;
    if let Some(state) = app.try_state::<RoundWindowState>() {
        if let Ok(pos) = win.outer_position() {
            let monitor = win.current_monitor().ok().flatten();
            let (clamped_x, clamped_y) = clamp_physical_position(
                app,
                monitor,
                pos.x,
                pos.y,
                state.geometry().scale,
            );
            state.update_position_in_memory(clamped_x, clamped_y);
            to_persist = Some(state.geometry_save());
        }
    }

    if let Some(state) = app.try_state::<RoundWindowState>() {
        *state.applied_capture_mode.lock() = None;
    }
    let close = || win.close().map_err(|e| UiError::new("ROUND_WINDOW_CLOSE_FAILED", e.to_string()));
    if let Some(state) = app.try_state::<RoundWindowState>() {
        state.request_close(close)?;
    } else {
        close()?;
    }
    Ok(to_persist)
}

/// Closes `"round-pip"` if open, persisting its clamped physical position off
/// the UI thread.
pub fn close(app: &tauri::AppHandle) -> Result<(), UiError> {
    let save = {
        let state = app.try_state::<RoundWindowState>();
        let _guard = state.as_deref().map(|s| s.lock_lifecycle());
        close_in_memory(app)?
    };
    if let Some(save) = save {
        spawn_save_geometry(save);
    }
    Ok(())
}

/// Clears the latest playback session and closes `"round-pip"` under a single
/// non-reentrant `lifecycle` lock acquisition, persisting geometry off the UI thread.
pub fn close_and_clear_session(app: &tauri::AppHandle) -> Result<(), UiError> {
    close_for_session_and_clear(app, None)
}

fn session_allows_close(
    latest: Option<&RoundWindowSession>,
    expected_session_id: Option<&str>,
) -> bool {
    let Some(req_id) = expected_session_id else {
        return true;
    };
    let Some(current) = latest else {
        return false;
    };
    match current.session_id.as_deref() {
        None => true,
        Some(cur_id) => !req_id.is_empty() && cur_id == req_id,
    }
}

/// Closes `"round-pip"` only if `expected_session_id` is `None` or matches the
/// currently active session's `session_id` (or the current session has no ID).
/// Prevents a delayed close from an older round playback session from killing a
/// newly opened floating round window.
pub fn close_for_session_and_clear(
    app: &tauri::AppHandle,
    expected_session_id: Option<&str>,
) -> Result<(), UiError> {
    let save = {
        let state = app.try_state::<RoundWindowState>();
        let _guard = state.as_deref().map(|s| s.lock_lifecycle());
        if expected_session_id.is_some() {
            let Some(state_ref) = state.as_deref() else {
                return Ok(());
            };
            let latest = state_ref.latest_session();
            if !session_allows_close(latest.as_ref(), expected_session_id) {
                return Ok(());
            }
        }
        let save = close_in_memory(app)?;
        if let Some(state_ref) = state.as_deref() {
            state_ref.bump_lifecycle_epoch();
            state_ref.set_latest_session(None);
        }
        save
    };
    if let Some(save) = save {
        spawn_save_geometry(save);
    }
    Ok(())
}

/// Opens or updates `"round-pip"` and optionally relays `session` under a single
/// `lifecycle` lock acquisition, aborting cleanly if `lifecycle_epoch` advanced.
pub fn open_or_update_for_epoch(
    app: &tauri::AppHandle,
    expected_epoch: Option<u64>,
    scale: u32,
    session: Option<&RoundWindowSession>,
) -> Result<(), UiError> {
    let save = {
        let state = app.try_state::<RoundWindowState>();
        let _guard = state.as_deref().map(|s| s.lock_lifecycle());
        if let (Some(state_ref), Some(epoch)) = (state.as_deref(), expected_epoch) {
            if state_ref.current_lifecycle_epoch() != epoch {
                return Err(UiError::new(
                    "ROUND_WINDOW_OPEN_CANCELLED",
                    "round window open superseded by a newer open or close",
                ));
            }
        }
        let save = open_or_update_in_memory(app, scale)?;
        if let Some(sess) = session {
            if let Some(state_ref) = state.as_deref() {
                state_ref.set_latest_session(Some(sess.clone()));
            }
            if let Err(err) = app.emit_to(ROUND_WINDOW_LABEL, EVENT_ROUND_SESSION, sess) {
                match close_in_memory(app) {
                    Ok(_) => {
                        if let Some(state_ref) = state.as_deref() {
                            state_ref.set_latest_session(None);
                        }
                        return Err(UiError::new("ROUND_WINDOW_EMIT_FAILED", err.to_string()));
                    }
                    Err(close_err) => {
                        return Err(UiError::new(
                            "ROUND_WINDOW_CLEANUP_FAILED",
                            format!("{err}; cleanup failed: {}", close_err.message),
                        ));
                    }
                }
            }
        }
        save
    };
    if let Some(save) = save {
        spawn_save_geometry(save);
    }
    Ok(())
}

/// Updates scale (when requested or when an open window differs from `session.scale`)
/// and optionally relays `session` under a single `lifecycle` lock acquisition.
pub fn update_for_epoch(
    app: &tauri::AppHandle,
    expected_epoch: Option<u64>,
    scale: Option<u32>,
    session: Option<&RoundWindowSession>,
) -> Result<(), UiError> {
    let save = {
        let state = app.try_state::<RoundWindowState>();
        let _guard = state.as_deref().map(|s| s.lock_lifecycle());
        if let (Some(state_ref), Some(epoch)) = (state.as_deref(), expected_epoch) {
            if state_ref.current_lifecycle_epoch() != epoch {
                return Ok(());
            }
        }
        if app.get_webview_window(ROUND_WINDOW_LABEL).is_none() {
            return Ok(());
        }
        let active_session = state.as_deref().and_then(|s| s.latest_session());
        if let Some(sess) = session {
            let Some(cur) = active_session.as_ref() else {
                return Ok(());
            };
            match (sess.session_id.as_deref(), cur.session_id.as_deref()) {
                (Some(req_id), Some(cur_id)) if !req_id.is_empty() && req_id == cur_id && sess.slot == cur.slot => {}
                _ => return Ok(()),
            }
        } else if active_session.is_none() {
            return Ok(());
        }
        let mut save = None;
        if let Some(target_scale) = scale {
            save = open_or_update_in_memory(app, target_scale)?;
        } else if let Some(sess) = session {
            let current_scale = state.as_deref().map(|s| s.geometry().scale);
            if current_scale.is_some_and(|s| s != clamp_scale(sess.scale)) {
                save = open_or_update_in_memory(app, sess.scale)?;
            }
        }
        if let Some(sess) = session {
            if let Some(state_ref) = state.as_deref() {
                state_ref.set_latest_session(Some(sess.clone()));
            }
            app.emit_to(ROUND_WINDOW_LABEL, EVENT_ROUND_SESSION, sess)
                .map_err(|e| UiError::new("ROUND_WINDOW_EMIT_FAILED", e.to_string()))?;
        }
        save
    };
    if let Some(save) = save {
        spawn_save_geometry(save);
    }
    Ok(())
}

/// Synchronously closes `"round-pip"` and flushes geometry (used on process exit).
pub fn close_sync(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<RoundWindowState>() {
        state.bump_lifecycle_epoch();
        let _guard = state.lock_lifecycle();
        state.set_latest_session(None);
        if let Ok(Some(save)) = close_in_memory(app) {
            save.write();
        } else {
            state.persist_geometry();
        }
    } else if let Ok(Some(save)) = close_in_memory(app) {
        save.write();
    }
}

/// Async variant of [`close`] for async Tauri commands: dispatches lifecycle +
/// Win32 close work onto the main UI thread (avoiding deadlock with UI-thread
/// `close_sync`), then awaits `save_geometry` off the UI thread.
pub async fn close_async(app: &tauri::AppHandle) -> Result<(), UiError> {
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<Option<GeometrySave>, UiError>>();
    let app_handle = app.clone();
    app.run_on_main_thread(move || {
        let res = {
            let state = app_handle.try_state::<RoundWindowState>();
            let _guard = state.as_deref().map(|s| s.lock_lifecycle());
            close_in_memory(&app_handle)
        };
        let _ = tx.send(res);
    })
    .map_err(UiError::internal)?;
    let save = rx.await.map_err(UiError::internal)??;
    if let Some(save) = save {
        persist_geometry_blocking(save).await;
    }
    Ok(())
}

fn session_relay_matches_epoch(
    current_epoch: u64,
    expected_epoch: Option<u64>,
    active_session: Option<&RoundWindowSession>,
    incoming: &RoundWindowSession,
) -> bool {
    if let Some(epoch) = expected_epoch {
        if current_epoch != epoch {
            return false;
        }
    }
    if let Some(cur) = active_session {
        if cur.slot != incoming.slot {
            return false;
        }
        if let Some(cur_id) = cur.session_id.as_deref().filter(|id| !id.is_empty()) {
            match incoming.session_id.as_deref() {
                Some(inc_id) if !inc_id.is_empty() && inc_id == cur_id => {}
                _ => return false,
            }
        }
    }
    true
}

/// Relays playback session state from `"main"` to `"round-pip"`, rejecting stale
/// delayed relays whose epoch or active session identity no longer matches.
pub fn emit_session_for_epoch(
    app: &tauri::AppHandle,
    expected_epoch: Option<u64>,
    session: &RoundWindowSession,
) -> Result<bool, UiError> {
    let state = app.try_state::<RoundWindowState>();
    let _guard = state.as_deref().map(|s| s.lock_lifecycle());
    if let Some(state_ref) = state.as_deref() {
        let active = state_ref.latest_session();
        if !session_relay_matches_epoch(
            state_ref.current_lifecycle_epoch(),
            expected_epoch,
            active.as_ref(),
            session,
        ) {
            return Ok(false);
        }
        state_ref.set_latest_session(Some(session.clone()));
    }
    app.emit_to(ROUND_WINDOW_LABEL, EVENT_ROUND_SESSION, session)
        .map_err(|e| UiError::new("ROUND_WINDOW_EMIT_FAILED", e.to_string()))?;
    Ok(true)
}

/// Relays playback session state from `"main"` to `"round-pip"`.
pub fn emit_session(app: &tauri::AppHandle, session: &RoundWindowSession) -> Result<(), UiError> {
    let _ = emit_session_for_epoch(app, None, session)?;
    Ok(())
}

fn validate_round_command(command: &RoundWindowCommand) -> Result<(), UiError> {
    const ALLOWED: &[&str] = &[
        "ready", "play", "pause", "progress", "ended", "return", "close", "error", "seek", "rate",
        "mute", "unmute", "toggle", "volume",
    ];
    if !ALLOWED.contains(&command.command.as_str()) {
        return Err(UiError::new("INVALID_ROUND_COMMAND", "unsupported round command"));
    }
    if let Some(v) = command.value {
        if !v.is_finite() {
            return Err(UiError::new("INVALID_ROUND_COMMAND", "non-finite command value"));
        }
        if command.command == "volume" && !(0.0..=1.0).contains(&v) {
            return Err(UiError::new("INVALID_ROUND_COMMAND", "volume out of range"));
        }
    } else if command.command == "volume" {
        return Err(UiError::new("INVALID_ROUND_COMMAND", "missing volume value"));
    }
    Ok(())
}

/// Relays playback control commands from `"round-pip"` to `"main"`.
pub fn emit_command(app: &tauri::AppHandle, command: &RoundWindowCommand) -> Result<(), UiError> {
    validate_round_command(command)?;
    if command.command == "return" {
        let matches_active = app
            .try_state::<RoundWindowState>()
            .and_then(|s| s.latest_session())
            .is_some_and(|cur| {
                cur.session_id.is_some()
                    && command.session_id == cur.session_id
                    && command.slot == cur.slot
            });
        if matches_active {
            crate::tray::show_main(app);
        }
    }
    app.emit_to("main", EVENT_ROUND_COMMAND, command)
        .map_err(|e| UiError::new("ROUND_WINDOW_EMIT_FAILED", e.to_string()))
}

fn monitor_scale_factor(monitor: &tauri::Monitor) -> f64 {
    let sf = monitor.scale_factor();
    if sf.is_finite() && sf > 0.0 { sf } else { 1.0 }
}

fn monitor_to_work_area(monitor: &tauri::Monitor) -> MonitorWorkArea {
    let wa = monitor.work_area();
    MonitorWorkArea {
        x: wa.position.x,
        y: wa.position.y,
        width: i32::try_from(wa.size.width).unwrap_or(i32::MAX).max(1),
        height: i32::try_from(wa.size.height).unwrap_or(i32::MAX).max(1),
    }
}

fn resolve_work_area(
    app: &tauri::AppHandle,
    saved_x: Option<i32>,
    saved_y: Option<i32>,
) -> (MonitorWorkArea, f64) {
    if let (Some(x), Some(y)) = (saved_x, saved_y) {
        if let Ok(monitors) = app.available_monitors() {
            for monitor in monitors {
                let area = monitor_to_work_area(&monitor);
                if x >= area.x
                    && x < area.x.saturating_add(area.width)
                    && y >= area.y
                    && y < area.y.saturating_add(area.height)
                {
                    return (area, monitor_scale_factor(&monitor));
                }
            }
        }
    }

    if let Some(main) = app.get_webview_window("main") {
        if let Ok(Some(monitor)) = main.current_monitor() {
            return (monitor_to_work_area(&monitor), monitor_scale_factor(&monitor));
        }
    }

    if let Ok(Some(monitor)) = app.primary_monitor() {
        return (monitor_to_work_area(&monitor), monitor_scale_factor(&monitor));
    }

    if let Ok(monitors) = app.available_monitors() {
        if let Some(first) = monitors.first() {
            return (monitor_to_work_area(first), monitor_scale_factor(first));
        }
    }

    (
        MonitorWorkArea {
            x: 0,
            y: 0,
            width: 1280,
            height: 720,
        },
        1.0,
    )
}

fn load_geometry(path: &Path) -> RoundWindowGeometry {
    let Ok(raw) = fs::read(path) else {
        return RoundWindowGeometry::default();
    };
    let mut geom: RoundWindowGeometry = serde_json::from_slice(&raw).unwrap_or_default();
    geom.scale = clamp_scale(geom.scale);
    geom
}

fn save_geometry(path: &Path, geometry: &RoundWindowGeometry) -> std::io::Result<()> {
    let raw = serde_json::to_vec(geometry).map_err(std::io::Error::other)?;
    crate::config::write_private_json(path, &raw)
}

fn spawn_save_geometry(save: GeometrySave) {
    tauri::async_runtime::spawn_blocking(move || save.write());
}

async fn persist_geometry_blocking(save: GeometrySave) {
    let _ = tokio::task::spawn_blocking(move || save.write()).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_failure_reports_whether_cleanup_succeeded() {
        let open_error = || UiError::new("ROUND_WINDOW_OPEN_FAILED", "show failed");
        let failed = cleanup_open_error(open_error(), || Err::<(), _>("destroy failed"));
        assert_eq!(failed.code, "ROUND_WINDOW_CLEANUP_FAILED");
        assert!(failed.message.contains("show failed"));
        assert!(failed.message.contains("destroy failed"));
        let cleaned = cleanup_open_error(open_error(), || Ok::<(), &str>(()));
        assert_eq!(cleaned.code, "ROUND_WINDOW_OPEN_FAILED");
    }

    #[test]
    fn closing_handles_immediate_destruction_failure_and_duplicate_requests() {
        let state = RoundWindowState::new(std::env::temp_dir().join("alpha-round-close-test"));
        state.request_close(|| {
            assert!(state.is_closing());
            state.on_window_destroyed();
            Ok::<(), ()>(())
        }).unwrap();
        assert!(!state.is_closing());
        assert_eq!(state.request_close(|| Err("failed")), Err("failed"));
        assert!(!state.is_closing());
        state.request_close(|| Ok::<(), ()>(())).unwrap();
        assert!(state.is_closing());
        state.request_close::<()>(|| panic!("duplicate close")).unwrap();
        state.on_window_destroyed();
        assert!(!state.is_closing());
    }

    #[test]
    fn later_lifecycle_requests_invalidate_pending_opens() {
        let state = RoundWindowState::new(std::env::temp_dir().join("alpha-round-epoch-test"));
        let first = state.bump_lifecycle_epoch();
        let second = state.bump_lifecycle_epoch();
        assert_ne!(first, state.current_lifecycle_epoch());
        assert_eq!(second, state.current_lifecycle_epoch());
        state.bump_lifecycle_epoch();
        assert_ne!(second, state.current_lifecycle_epoch());
    }

    #[test]
    fn round_window_scale_and_diameter_clamped() {
        assert_eq!(clamp_scale(50), 100);
        assert_eq!(clamp_scale(150), 150);
        assert_eq!(clamp_scale(300), 200);
        assert_eq!(window_diameter_for_scale(100), 220);
        assert_eq!(window_diameter_for_scale(150), 330);
        assert_eq!(window_diameter_for_scale(200), 440);
        assert_eq!(window_diameter_for_scale(10), 220);
        assert_eq!(window_diameter_for_scale(500), 440);
    }

    #[test]
    fn round_window_clamps_position_to_monitor_work_area() {
        let area = MonitorWorkArea {
            x: 100,
            y: 50,
            width: 1920,
            height: 1000,
        };
        assert_eq!(clamp_to_work_area(-50, 0, 220, area), (100, 50));
        assert_eq!(
            clamp_to_work_area(3000, 2000, 220, area),
            (100 + 1920 - 220, 50 + 1000 - 220)
        );
        assert_eq!(clamp_to_work_area(500, 400, 220, area), (500, 400));
    }

    #[test]
    fn round_window_state_persists_clamped_geometry() {
        let dir = std::env::temp_dir().join(format!("project_alpha-round-win-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let state = RoundWindowState::new(dir.clone());
        assert_eq!(state.geometry(), RoundWindowGeometry::default());

        let updated = state.set_geometry(Some(320), Some(180), 240);
        assert_eq!(updated.x, Some(320));
        assert_eq!(updated.y, Some(180));
        assert_eq!(updated.scale, 200);

        let reloaded = RoundWindowState::new(dir.clone());
        assert_eq!(reloaded.geometry(), updated);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn round_window_memory_position_update_defers_disk_write_until_persist() {
        let dir = std::env::temp_dir().join(format!("project_alpha-round-win-mem-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let state = RoundWindowState::new(dir.clone());
        state.set_geometry(Some(100), Some(100), 125);
        let mem_geom = state.update_position_in_memory(420, 260);
        assert_eq!(mem_geom.x, Some(420));
        assert_eq!(mem_geom.y, Some(260));

        // Disk still has the previously persisted coordinates.
        let before_persist = RoundWindowState::new(dir.clone());
        assert_eq!(before_persist.geometry().x, Some(100));
        assert_eq!(before_persist.geometry().y, Some(100));

        state.persist_geometry();
        let after_persist = RoundWindowState::new(dir.clone());
        assert_eq!(after_persist.geometry(), mem_geom);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn physical_diameter_and_mixed_dpi_clamping() {
        assert_eq!(physical_diameter_for_scale(100, 1.0), 220);
        assert_eq!(physical_diameter_for_scale(100, 1.5), 330);
        assert_eq!(physical_diameter_for_scale(100, 2.0), 440);
        assert_eq!(physical_diameter_for_scale(100, 0.0), 220);
        assert_eq!(physical_diameter_for_scale(100, f64::NAN), 220);

        // Secondary 4K @ 200% monitor sitting right of a 1920x1080 @ 100% primary.
        let secondary_phys = MonitorWorkArea {
            x: 1920,
            y: 0,
            width: 3840,
            height: 2160,
        };
        let phys_size = physical_diameter_for_scale(100, 2.0);
        assert_eq!(
            clamp_to_work_area(2500, 300, phys_size, secondary_phys),
            (2500, 300)
        );
        assert_eq!(
            clamp_to_work_area(6000, 3000, phys_size, secondary_phys),
            (1920 + 3840 - 440, 2160 - 440)
        );
    }

    #[test]
    fn geometry_save_watermark_blocks_stale_write_after_failed_io_and_allows_newer_retry() {
        let dir = std::env::temp_dir().join(format!("project_alpha-round-watermark-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let state = RoundWindowState::new(dir.clone());
        state.set_geometry(Some(10), Some(20), 100);

        state.set_geometry_in_memory(Some(111), Some(222), 110);
        let stale_rev1 = state.geometry_save();

        state.set_geometry_in_memory(Some(333), Some(444), 125);
        let mut failing_rev2 = state.geometry_save();
        // Force I/O failure on rev2 by pointing at a non-writable directory path.
        let blocker = dir.join("blocked-file");
        fs::create_dir_all(&blocker).unwrap();
        failing_rev2.path = blocker.clone();
        failing_rev2.write();
        assert!(blocker.is_dir(), "simulated failing save must leave directory intact");
        let after_failed_rev2 = RoundWindowState::new(dir.clone()).geometry();
        assert_eq!(after_failed_rev2.x, Some(10));
        assert_eq!(after_failed_rev2.y, Some(20));

        // Now older rev1 runs out-of-order: must NOT overwrite disk with stale (111, 222).
        stale_rev1.write();
        let after_stale = RoundWindowState::new(dir.clone()).geometry();
        assert_eq!(after_stale.x, Some(10));
        assert_eq!(after_stale.y, Some(20));

        // Subsequent fresh save (rev3 > rev2) must succeed and persist (333, 444).
        let retry_rev3 = state.geometry_save();
        retry_rev3.write();
        let after_retry = RoundWindowState::new(dir.clone()).geometry();
        assert_eq!(after_retry.x, Some(333));
        assert_eq!(after_retry.y, Some(444));
        assert_eq!(after_retry.scale, 125);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn validate_round_command_enforces_allowlist_and_finite_values() {
        assert!(validate_round_command(&RoundWindowCommand {
            command: "seek".into(),
            value: Some(12.5),
            session_id: Some("1:2:default".into()),
            slot: Some("default".into()),
        })
        .is_ok());
        assert!(validate_round_command(&RoundWindowCommand {
            command: "ready".into(),
            value: None,
            session_id: None,
            slot: None,
        })
        .is_ok());
        assert_eq!(
            validate_round_command(&RoundWindowCommand {
                command: "eval_arbitrary".into(),
                value: None,
                session_id: None,
                slot: None,
            })
            .unwrap_err()
            .code,
            "INVALID_ROUND_COMMAND"
        );
        for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            assert_eq!(
                validate_round_command(&RoundWindowCommand {
                    command: "seek".into(),
                    value: Some(bad),
                    session_id: None,
                    slot: None,
                })
                .unwrap_err()
                .code,
                "INVALID_ROUND_COMMAND"
            );
        }
        assert!(validate_round_command(&RoundWindowCommand {
            command: "volume".into(),
            value: Some(0.65),
            session_id: None,
            slot: None,
        })
        .is_ok());
        for bad_vol in [None, Some(-0.1), Some(1.25)] {
            assert_eq!(
                validate_round_command(&RoundWindowCommand {
                    command: "volume".into(),
                    value: bad_vol,
                    session_id: None,
                    slot: None,
                })
                .unwrap_err()
                .code,
                "INVALID_ROUND_COMMAND"
            );
        }
    }

    #[test]
    fn session_allows_close_matches_documented_contract_and_relay_rejects_stale_epoch() {
        let make_sess = |id: Option<&str>, slot: &str| RoundWindowSession {
            session_id: id.map(str::to_owned),
            slot: Some(slot.to_owned()),
            peer_id: 1,
            message_id: 2,
            src: "file:///a.mp4".into(),
            title: "Alice".into(),
            position_sec: 0.0,
            duration_sec: 10.0,
            playing: true,
            muted: false,
            volume: 1.0,
            playback_rate: 1.0,
            scale: 220,
        };

        let no_id = make_sess(None, "1");
        let sess_a = make_sess(Some("s-a"), "1");
        let sess_b = make_sess(Some("s-b"), "1");

        // No active session -> expected ID must not close.
        assert!(!session_allows_close(None, Some("s-a")));
        // Active session with no ID -> documented contract allows close.
        assert!(session_allows_close(Some(&no_id), Some("s-a")));
        // Active session with matching ID -> allows close; mismatched or empty rejects.
        assert!(session_allows_close(Some(&sess_a), Some("s-a")));
        assert!(!session_allows_close(Some(&sess_a), Some("s-b")));
        assert!(!session_allows_close(Some(&sess_a), Some("")));
        assert!(session_allows_close(Some(&sess_a), None));

        // Delayed relay with stale epoch, mismatched slot, or identity-less update against known active ID must be rejected.
        assert!(!session_relay_matches_epoch(5, Some(4), Some(&sess_b), &sess_a));
        assert!(!session_relay_matches_epoch(5, Some(5), Some(&sess_b), &sess_a));
        assert!(!session_relay_matches_epoch(5, None, Some(&sess_b), &no_id));
        assert!(!session_relay_matches_epoch(5, None, Some(&sess_b), &make_sess(None, "2")));
        assert!(session_relay_matches_epoch(5, Some(5), Some(&sess_b), &sess_b));
    }
}
