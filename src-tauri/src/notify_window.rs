//! Custom desktop notification popup window (`"notify-popup"`).
//!
//! Renders incoming chat and local notifications in a frameless, transparent,
//! always-on-top WebView2 popup anchored to the bottom-right corner of the
//! primary monitor work area:
//! - Never steals keyboard focus on show, update, or resize (`WS_EX_NOACTIVATE`
//!   + `WS_EX_TOOLWINDOW` + `SetWindowPos(..., SWP_NOACTIVATE | SWP_SHOWWINDOW)`).
//! - Temporarily lifts `WS_EX_NOACTIVATE` and focuses only when the user opens
//!   inline Quick Reply (`notify_popup_focus_reply(true)`), automatically
//!   restoring `WS_EX_NOACTIVATE` on blur or close.
//! - Keeps zero idle RAM by hiding immediately when the queue empties and
//!   destroying the WebView2 window after 15 seconds of inactivity.
//! - Continues working while `"main"` is closed to the system tray; only torn
//!   down in `windows_notify::shutdown()`.

use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use parking_lot::{Mutex, MutexGuard};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::error::UiError;
use crate::windows_notify::{
    self, ChatNotification, LocalNotification, MAX_REPLY_CHARS, ToastScope,
};

pub const NOTIFY_WINDOW_LABEL: &str = "notify-popup";
pub const EVENT_NOTIFY_UPDATE: &str = "notify-popup:update";

pub const POPUP_WIDTH_LOGICAL: f64 = 376.0;
pub const POPUP_MIN_HEIGHT_LOGICAL: f64 = 84.0;
pub const POPUP_MAX_HEIGHT_LOGICAL: f64 = 560.0;
pub const POPUP_DEFAULT_HEIGHT_LOGICAL: f64 = 128.0;
pub const POPUP_MARGIN_LOGICAL: f64 = 16.0;
pub const MAX_VISIBLE_ITEMS: usize = 4;
pub const MAX_AVATAR_BYTES: usize = 256 * 1024;
const IDLE_DESTROY_SECS: u64 = 15;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CustomNotificationItem {
    pub id: String,
    /// Opaque identity inherited only across consecutive replyable cards for this conversation.
    pub reply_key: Option<String>,
    #[ts(type = "\"chat\" | \"local\"")]
    pub kind: String,
    pub title: String,
    pub body: String,
    pub attribution: String,
    pub avatar_data_url: Option<String>,
    pub can_reply: bool,
    pub allow_mark_read: bool,
    pub redacted: bool,
    pub silent: bool,
    pub created_at_ms: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CustomNotificationSnapshot {
    pub items: Vec<CustomNotificationItem>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ReplyState {
    Idle,
    InFlight,
    Done,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum EntryTarget {
    Chat {
        slot: String,
        peer_id: i64,
        topic_id: Option<i32>,
        message_id: i32,
        group_key: String,
    },
    Local {
        slot: Option<String>,
        peer_id: Option<i64>,
    },
    Preview,
}

#[derive(Clone, Debug)]
struct QueueEntry {
    item: CustomNotificationItem,
    target: EntryTarget,
    privacy_gen: u64,
    reply_state: ReplyState,
}

#[derive(Debug)]
struct NotificationQueue {
    min_privacy_gen: u64,
    entries: Vec<QueueEntry>,
}

impl NotificationQueue {
    fn new() -> Self {
        Self {
            min_privacy_gen: 1,
            entries: Vec::with_capacity(MAX_VISIBLE_ITEMS),
        }
    }

    fn snapshot(&self) -> CustomNotificationSnapshot {
        CustomNotificationSnapshot {
            items: self.entries.iter().map(|e| e.item.clone()).collect(),
        }
    }

    fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    fn push(&mut self, mut entry: QueueEntry) -> bool {
        if entry.privacy_gen < self.min_privacy_gen {
            return false;
        }
        match &entry.target {
            EntryTarget::Chat { group_key, .. } => {
                // Keep the latest message per chat/topic so rapid messages update
                // smoothly instead of crowding out other conversations.
                self.entries.retain(|existing| {
                    let same = matches!(
                        &existing.target,
                        EntryTarget::Chat { group_key: existing_key, .. } if existing_key == group_key
                    );
                    if same && entry.privacy_gen == existing.privacy_gen && entry.item.can_reply {
                        if let Some(key) = &existing.item.reply_key {
                            entry.item.reply_key = Some(key.clone());
                        }
                    }
                    !same
                });
            }
            EntryTarget::Preview => {
                self.entries
                    .retain(|existing| !matches!(existing.target, EntryTarget::Preview));
            }
            EntryTarget::Local { .. } => {}
        }
        self.entries.insert(0, entry);
        if self.entries.len() > MAX_VISIBLE_ITEMS {
            self.entries.truncate(MAX_VISIBLE_ITEMS);
        }
        true
    }

    fn attach_avatar(&mut self, id: &str, avatar: String) -> bool {
        let Some(entry) = self.entries.iter_mut().find(|e| e.item.id == id && !e.item.redacted) else {
            return false;
        };
        entry.item.avatar_data_url = Some(avatar);
        true
    }

    fn reply_target(&mut self, id: &str) -> Result<&mut QueueEntry, UiError> {
        self.entries.iter_mut().find(|e| e.item.id == id).ok_or_else(|| {
            UiError::new("NOTIFY_REPLY_STALE", "Уведомление устарело. Ответ не отправлен.")
        })
    }

    fn remove_by_id(&mut self, id: &str) -> Option<QueueEntry> {
        let idx = self.entries.iter().position(|e| e.item.id == id)?;
        Some(self.entries.remove(idx))
    }

    fn clear_scope(&mut self, scope: &ToastScope) -> bool {
        let before = self.entries.len();
        self.entries.retain(|entry| match &entry.target {
            EntryTarget::Chat {
                slot,
                peer_id,
                topic_id,
                message_id,
                ..
            } => !scope.contains(slot, *peer_id, *topic_id, *message_id),
            EntryTarget::Local {
                slot: Some(slot),
                peer_id: Some(peer_id),
            } => !(scope.max_msg_id.is_none()
                && scope.slot == *slot
                && scope.peer_id == *peer_id),
            _ => true,
        });
        self.entries.len() != before
    }

    fn clear_all(&mut self, min_gen: u64) -> bool {
        self.min_privacy_gen = self.min_privacy_gen.max(min_gen);
        let before = self.entries.len();
        self.entries
            .retain(|entry| entry.privacy_gen >= self.min_privacy_gen);
        self.entries.len() != before
    }

    fn dismiss_all(&mut self) -> bool {
        if self.entries.is_empty() {
            return false;
        }
        self.entries.clear();
        true
    }
}

struct NotifyWindowState {
    queue: Mutex<NotificationQueue>,
    seq: AtomicU64,
    idle_epoch: AtomicU64,
    logical_height: Mutex<f64>,
    reply_focused: AtomicBool,
    lifecycle: Mutex<()>,
    applied_capture_mode: Mutex<Option<u8>>,
}

impl NotifyWindowState {
    fn new() -> Self {
        Self {
            queue: Mutex::new(NotificationQueue::new()),
            seq: AtomicU64::new(1),
            idle_epoch: AtomicU64::new(0),
            logical_height: Mutex::new(POPUP_DEFAULT_HEIGHT_LOGICAL),
            reply_focused: AtomicBool::new(false),
            lifecycle: Mutex::new(()),
            applied_capture_mode: Mutex::new(None),
        }
    }

    fn next_id(&self, prefix: &str) -> String {
        let n = self.seq.fetch_add(1, Ordering::Relaxed);
        let ms = now_unix_ms();
        format!("{prefix}{n:x}_{:x}", ms & 0xffff_ffff)
    }

    fn lock_queue(&self) -> MutexGuard<'_, NotificationQueue> {
        self.queue.lock()
    }

    fn lock_lifecycle(&self) -> MutexGuard<'_, ()> {
        self.lifecycle.lock()
    }

    fn current_logical_height(&self) -> f64 {
        *self.logical_height.lock()
    }

    fn set_logical_height(&self, h: f64) {
        *self.logical_height.lock() = h;
    }

    fn bump_idle_epoch(&self) -> u64 {
        self.idle_epoch.fetch_add(1, Ordering::AcqRel) + 1
    }

    fn current_idle_epoch(&self) -> u64 {
        self.idle_epoch.load(Ordering::Acquire)
    }

    fn is_empty(&self) -> bool {
        self.lock_queue().is_empty()
    }
}

static APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();
static STATE: OnceLock<NotifyWindowState> = OnceLock::new();

fn state() -> &'static NotifyWindowState {
    STATE.get_or_init(NotifyWindowState::new)
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}

/// Initializes the custom notification popup subsystem with the application handle.
pub fn init(app: &AppHandle) {
    let _ = APP_HANDLE.set(app.clone());
    let _ = state();
}

/// Builds a `CustomNotificationItem` for a chat notification, enforcing last-line
/// redaction (stripping title, body, attribution, avatar, quick reply, and mark-read).
pub(crate) fn build_chat_item(
    id: String,
    notif: &ChatNotification,
    avatar_data_url: Option<String>,
    created_at_ms: u64,
) -> CustomNotificationItem {
    let (title, body) = notif.display_text();
    let redacted = notif.redacted;
    CustomNotificationItem {
        reply_key: (!redacted && notif.can_reply).then(|| id.clone()),
        id,
        kind: "chat".to_owned(),
        title: title.to_owned(),
        body: body.to_owned(),
        attribution: if redacted {
            "project_alpha".to_owned()
        } else {
            notif.attribution.clone()
        },
        avatar_data_url: if redacted { None } else { avatar_data_url },
        can_reply: !redacted && notif.can_reply,
        allow_mark_read: !redacted && notif.allow_mark_read,
        redacted,
        silent: notif.silent,
        created_at_ms,
    }
}

/// Builds a `CustomNotificationItem` for a local notification.
pub(crate) fn build_local_item(
    id: String,
    notif: &LocalNotification,
    redacted: bool,
    created_at_ms: u64,
) -> CustomNotificationItem {
    CustomNotificationItem {
        id,
        reply_key: None,
        kind: "local".to_owned(),
        title: notif.title.clone(),
        body: notif.body.clone(),
        attribution: "project_alpha".to_owned(),
        avatar_data_url: None,
        can_reply: false,
        allow_mark_read: false,
        redacted,
        silent: notif.silent,
        created_at_ms,
    }
}

fn sniff_image_mime(bytes: &[u8], path: &Path) -> Option<&'static str> {
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return Some("image/jpeg");
    }
    if bytes.len() >= 8 && &bytes[..8] == b"\x89PNG\r\n\x1a\n" {
        return Some("image/png");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("jpg" | "jpeg") => Some("image/jpeg"),
        Some("png") => Some("image/png"),
        Some("webp") => Some("image/webp"),
        _ => None,
    }
}

/// Reads an avatar image file (bounded to `MAX_AVATAR_BYTES`) and encodes it as a
/// `data:image/...;base64,...` URI. Must be called off the UI thread.
pub(crate) fn read_avatar_data_url(path: &Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_AVATAR_BYTES as u64 {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    if bytes.is_empty() || bytes.len() > MAX_AVATAR_BYTES {
        return None;
    }
    let mime = sniff_image_mime(&bytes, path)?;
    use base64::Engine as _;
    let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Some(format!("data:{mime};base64,{encoded}"))
}

/// Computes the physical `(x, y, width, height)` popup rectangle anchored to the
/// bottom-right of the given physical work area with DPI-scaled margins.
pub fn compute_popup_rect(
    area_x: i32,
    area_y: i32,
    area_w: i32,
    area_h: i32,
    scale_factor: f64,
    requested_height_logical: f64,
) -> (i32, i32, i32, i32) {
    let sf = if scale_factor.is_finite() && scale_factor > 0.0 {
        scale_factor
    } else {
        1.0
    };
    let clamped_h = if requested_height_logical.is_finite() {
        requested_height_logical.clamp(POPUP_MIN_HEIGHT_LOGICAL, POPUP_MAX_HEIGHT_LOGICAL)
    } else {
        POPUP_DEFAULT_HEIGHT_LOGICAL
    };
    let margin = (POPUP_MARGIN_LOGICAL * sf).round() as i32;
    let width = ((POPUP_WIDTH_LOGICAL * sf).round() as i32).clamp(1, area_w.max(1));
    let height = ((clamped_h * sf).round() as i32).clamp(1, area_h.max(1));
    let x = (area_x + area_w - width - margin).max(area_x);
    let y = (area_y + area_h - height - margin).max(area_y);
    (x, y, width, height)
}

#[cfg(windows)]
mod win32 {
    use super::*;
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GWL_EXSTYLE, HWND_TOPMOST, SPI_GETWORKAREA, SW_HIDE, SWP_FRAMECHANGED, SWP_NOACTIVATE,
        SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW, SetForegroundWindow, SetWindowPos, ShowWindow,
        SystemParametersInfoW, WS_EX_APPWINDOW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
    };

    #[cfg(target_pointer_width = "64")]
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetWindowLongPtrW, SetWindowLongPtrW};
    #[cfg(target_pointer_width = "32")]
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowLongW as GetWindowLongPtrW, SetWindowLongW as SetWindowLongPtrW,
    };

    pub fn primary_work_area(app: &AppHandle) -> (i32, i32, i32, i32, f64) {
        let sf = app
            .primary_monitor()
            .ok()
            .flatten()
            .map(|m| m.scale_factor())
            .filter(|sf| sf.is_finite() && *sf > 0.0)
            .unwrap_or(1.0);

        let mut rect = RECT::default();
        let ok = unsafe {
            SystemParametersInfoW(
                SPI_GETWORKAREA,
                0,
                (&mut rect as *mut RECT).cast(),
                0,
            )
        };
        if ok != 0 {
            let w = (rect.right - rect.left).max(1);
            let h = (rect.bottom - rect.top).max(1);
            return (rect.left, rect.top, w, h, sf);
        }
        if let Ok(Some(monitor)) = app.primary_monitor() {
            let wa = monitor.work_area();
            return (
                wa.position.x,
                wa.position.y,
                i32::try_from(wa.size.width).unwrap_or(1920).max(1),
                i32::try_from(wa.size.height).unwrap_or(1080).max(1),
                sf,
            );
        }
        (0, 0, 1280, 720, sf)
    }

    pub fn apply_ex_styles(win: &WebviewWindow, no_activate: bool) {
        let Ok(hwnd) = win.hwnd() else { return };
        unsafe {
            let ex = GetWindowLongPtrW(hwnd.0, GWL_EXSTYLE);
            let base = (ex | (WS_EX_TOOLWINDOW | WS_EX_TOPMOST) as isize)
                & !(WS_EX_APPWINDOW as isize);
            let next = if no_activate {
                base | (WS_EX_NOACTIVATE as isize)
            } else {
                base & !(WS_EX_NOACTIVATE as isize)
            };
            if next != ex {
                SetWindowLongPtrW(hwnd.0, GWL_EXSTYLE, next);
            }
        }
    }

    pub fn position_window(win: &WebviewWindow, x: i32, y: i32, width: i32, height: i32, show: bool) {
        let Ok(hwnd) = win.hwnd() else { return };
        let mut flags = SWP_NOACTIVATE | SWP_FRAMECHANGED;
        if show {
            flags |= SWP_SHOWWINDOW;
        }
        unsafe {
            let _ = SetWindowPos(hwnd.0, HWND_TOPMOST, x, y, width, height, flags);
        }
    }

    pub fn hide_window(win: &WebviewWindow) {
        apply_ex_styles(win, true);
        if let Ok(hwnd) = win.hwnd() {
            unsafe {
                let _ = ShowWindow(hwnd.0, SW_HIDE);
            }
        } else {
            let _ = win.hide();
        }
    }

    pub fn set_reply_focus(win: &WebviewWindow, active: bool) {
        apply_ex_styles(win, !active);
        if let Ok(hwnd) = win.hwnd() {
            unsafe {
                let _ = SetWindowPos(
                    hwnd.0,
                    HWND_TOPMOST,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                );
                if active {
                    let _ = SetForegroundWindow(hwnd.0);
                }
            }
        }
        if active {
            let _ = win.set_focus();
        }
    }

    pub fn apply_capture_protection(
        app: &AppHandle,
        win: &WebviewWindow,
        is_new_window: bool,
    ) -> Result<(), UiError> {
        let Some(tg) = app.try_state::<crate::tg::Telegram>() else {
            return Ok(());
        };
        let mode = tg.settings.snapshot().capture_protection;
        let st = state();
        let prev_mode = *st.applied_capture_mode.lock();
        if !is_new_window && prev_mode == Some(mode) {
            return Ok(());
        }
        if mode > 0 || prev_mode.is_some_and(|m| m > 0) {
            if mode > 0 && !is_new_window {
                hide_window(win);
            }
            let hwnd = win
                .hwnd()
                .map_err(|e| UiError::new("NOTIFY_WINDOW_FAILED", e.to_string()))?;
            crate::windows_shell::set_capture_protection(hwnd, mode)
                .map_err(|e| UiError::new("NOTIFY_WINDOW_FAILED", e.to_string()))?;
        }
        *st.applied_capture_mode.lock() = Some(mode);
        Ok(())
    }

    pub fn update_capture_protection(app: &AppHandle, mode: u8) {
        let st = state();
        let _guard = st.lock_lifecycle();
        if let Some(win) = app.get_webview_window(NOTIFY_WINDOW_LABEL) {
            if let Ok(hwnd) = win.hwnd() {
                if crate::windows_shell::set_capture_protection(hwnd, mode).is_ok() {
                    *st.applied_capture_mode.lock() = Some(mode);
                }
            }
        } else {
            *st.applied_capture_mode.lock() = None;
        }
    }
}

#[cfg(not(windows))]
mod win32 {
    use super::*;

    pub fn primary_work_area(app: &AppHandle) -> (i32, i32, i32, i32, f64) {
        if let Ok(Some(monitor)) = app.primary_monitor() {
            let wa = monitor.work_area();
            let sf = monitor.scale_factor();
            let sf = if sf.is_finite() && sf > 0.0 { sf } else { 1.0 };
            return (
                wa.position.x,
                wa.position.y,
                i32::try_from(wa.size.width).unwrap_or(1280).max(1),
                i32::try_from(wa.size.height).unwrap_or(720).max(1),
                sf,
            );
        }
        (0, 0, 1280, 720, 1.0)
    }

    pub fn apply_ex_styles(_win: &WebviewWindow, _no_activate: bool) {}

    pub fn position_window(win: &WebviewWindow, x: i32, y: i32, width: i32, height: i32, show: bool) {
        let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
        let _ = win.set_size(tauri::PhysicalSize::new(width.max(1) as u32, height.max(1) as u32));
        if show {
            let _ = win.show();
        }
    }

    pub fn hide_window(win: &WebviewWindow) {
        let _ = win.hide();
    }

    pub fn set_reply_focus(win: &WebviewWindow, active: bool) {
        if active {
            let _ = win.set_focus();
        }
    }

    pub fn apply_capture_protection(
        _app: &AppHandle,
        _win: &WebviewWindow,
        _is_new_window: bool,
    ) -> Result<(), UiError> {
        Ok(())
    }

    pub fn update_capture_protection(_app: &AppHandle, _mode: u8) {}
}

/// Applies capture protection immediately when the setting changes in `"main"`.
/// Must be called on the main UI thread.
pub fn update_capture_protection(app: &AppHandle, mode: u8) {
    win32::update_capture_protection(app, mode);
}

/// Restores `WS_EX_NOACTIVATE` when `"notify-popup"` loses keyboard focus.
pub fn on_window_blur(window: &tauri::Window) {
    let st = state();
    st.reply_focused.store(false, Ordering::Release);
    if let Some(wv) = window.app_handle().get_webview_window(NOTIFY_WINDOW_LABEL) {
        win32::set_reply_focus(&wv, false);
    }
}

/// Resets cached window state when `"notify-popup"` is destroyed.
pub fn on_window_destroyed() {
    let st = state();
    st.reply_focused.store(false, Ordering::Release);
    *st.applied_capture_mode.lock() = None;
}

fn arm_idle_destroy(app: &AppHandle, expected_epoch: u64) {
    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(IDLE_DESTROY_SECS)).await;
        let st = state();
        if st.current_idle_epoch() != expected_epoch || !st.is_empty() {
            return;
        }
        let app_for_main = app_handle.clone();
        let _ = app_handle.run_on_main_thread(move || {
            let st = state();
            let _guard = st.lock_lifecycle();
            if st.current_idle_epoch() != expected_epoch || !st.is_empty() {
                return;
            }
            if let Some(win) = app_for_main.get_webview_window(NOTIFY_WINDOW_LABEL) {
                let _ = win.destroy();
            }
            *st.applied_capture_mode.lock() = None;
        });
    });
}

fn sync_window_on_main_thread(app: &AppHandle) {
    let st = state();
    let _guard = st.lock_lifecycle();
    let snapshot = st.lock_queue().snapshot();

    if snapshot.items.is_empty() {
        let epoch = st.bump_idle_epoch();
        st.reply_focused.store(false, Ordering::Release);
        if let Some(win) = app.get_webview_window(NOTIFY_WINDOW_LABEL) {
            let _ = app.emit_to(NOTIFY_WINDOW_LABEL, EVENT_NOTIFY_UPDATE, &snapshot);
            win32::hide_window(&win);
            arm_idle_destroy(app, epoch);
        }
        return;
    }

    st.bump_idle_epoch();
    let logical_height = st.current_logical_height();
    let (area_x, area_y, area_w, area_h, sf) = win32::primary_work_area(app);
    let (x, y, width, height) =
        compute_popup_rect(area_x, area_y, area_w, area_h, sf, logical_height);
    let no_activate = !st.reply_focused.load(Ordering::Acquire);

    if let Some(win) = app.get_webview_window(NOTIFY_WINDOW_LABEL) {
        win32::apply_ex_styles(&win, no_activate);
        if let Err(err) = win32::apply_capture_protection(app, &win, false) {
            tracing::warn!(?err, "notify-popup capture protection failed; destroying window");
            let _ = win.destroy();
            return;
        }
        win32::position_window(&win, x, y, width, height, true);
        let _ = app.emit_to(NOTIFY_WINDOW_LABEL, EVENT_NOTIFY_UPDATE, &snapshot);
        return;
    }

    let builder = WebviewWindowBuilder::new(
        app,
        NOTIFY_WINDOW_LABEL,
        WebviewUrl::App("index.html?window=notify-popup".into()),
    )
    .title("project_alpha — Уведомления")
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .focused(false)
    .visible(false)
    .inner_size(POPUP_WIDTH_LOGICAL, logical_height.clamp(POPUP_MIN_HEIGHT_LOGICAL, POPUP_MAX_HEIGHT_LOGICAL))
    .position(x as f64 / sf, y as f64 / sf);

    #[cfg(windows)]
    let builder = {
        // Must match `"main"`'s `additionalBrowserArgs` byte-for-byte because
        // both WebView2 windows share the default user data folder; mismatched
        // args cause `CreateCoreWebView2EnvironmentWithOptions` to fail with
        // `0x8007139F` (`ERROR_INVALID_STATE`).
        let browser_args = app
            .config()
            .app
            .windows
            .iter()
            .find(|w| w.label == "main")
            .or_else(|| app.config().app.windows.first())
            .and_then(|w| w.additional_browser_args.as_deref())
            .unwrap_or("--autoplay-policy=no-user-gesture-required");
        builder.additional_browser_args(browser_args)
    };

    let win = match builder.build() {
        Ok(w) => w,
        Err(err) => {
            tracing::warn!(%err, "failed to create notify-popup window");
            return;
        }
    };
    crate::webview::attach_permission_guard(&win);
    win32::apply_ex_styles(&win, no_activate);
    if let Err(err) = win32::apply_capture_protection(app, &win, true) {
        tracing::warn!(?err, "notify-popup initial capture protection failed; destroying window");
        let _ = win.destroy();
        return;
    }
    win32::position_window(&win, x, y, width, height, true);
    let _ = app.emit_to(NOTIFY_WINDOW_LABEL, EVENT_NOTIFY_UPDATE, &snapshot);
}

fn schedule_window_sync(app: &AppHandle) {
    let app_handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        sync_window_on_main_thread(&app_handle);
    });
}

fn schedule_window_sync_if_initialized() {
    if let Some(app) = APP_HANDLE.get() {
        schedule_window_sync(app);
    }
}

/// Enqueues a chat notification for display in `"notify-popup"`, reading any
/// unredacted circular avatar off the UI thread and enforcing privacy fences.
pub(crate) fn show_chat(
    app: &AppHandle,
    alert_epoch: u64,
    privacy_gen: u64,
    notif: ChatNotification,
) {
    let _ = APP_HANDLE.set(app.clone());
    if windows_notify::current_privacy_gen() != privacy_gen
        || crate::tray::notification_epoch() != Some(alert_epoch)
    {
        return;
    }
    // Commit delivery in enqueue order. Slow avatar reads can only decorate this exact card.
    let Some(notif) = windows_notify::normalize_chat_for_current_privacy(app, notif) else {
        return;
    };
    let st = state();
    let id = st.next_id("c");
    let entry = QueueEntry {
        item: build_chat_item(id.clone(), &notif, None, now_unix_ms()),
        target: EntryTarget::Chat {
            slot: notif.slot.clone(),
            peer_id: notif.peer_id,
            topic_id: notif.topic_id,
            message_id: notif.message_id,
            group_key: windows_notify::toast_group_key(&notif.slot, notif.peer_id, notif.topic_id),
        },
        privacy_gen,
        reply_state: ReplyState::Idle,
    };
    if !st.lock_queue().push(entry) { return; }
    schedule_window_sync(app);
    if notif.redacted { return; }
    let Some(path) = notif.avatar_path.clone() else { return; };
    let app_handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let Some(avatar) = read_avatar_data_url(&path) else { return; };
        if windows_notify::current_privacy_gen() != privacy_gen
            || crate::tray::notification_epoch() != Some(alert_epoch)
        {
            return;
        }
        let Some(notif) = windows_notify::normalize_chat_for_current_privacy(&app_handle, notif)
        else {
            return;
        };
        if !notif.redacted && st.lock_queue().attach_avatar(&id, avatar) {
            schedule_window_sync(&app_handle);
        }
    });
}

/// Enqueues a local notification for display in `"notify-popup"`.
pub(crate) fn show_local(
    app: &AppHandle,
    alert_epoch: u64,
    privacy_gen: u64,
    notif: LocalNotification,
) {
    let _ = APP_HANDLE.set(app.clone());
    if windows_notify::current_privacy_gen() != privacy_gen
        || crate::tray::notification_epoch() != Some(alert_epoch)
    {
        return;
    }
    let Some(notif) = windows_notify::normalize_local_for_current_privacy(app, notif) else {
        return;
    };
    let passcode_locked = app
        .try_state::<crate::vault::AppPasscodeStore>()
        .is_some_and(|s| s.is_locked());
    let is_spoiler = app
        .try_state::<crate::tg::Telegram>()
        .and_then(|tg| {
            notif
                .slot
                .as_deref()
                .zip(notif.peer_id)
                .map(|(s, pid)| tg.settings.privacy_for(s).spoiler_chat_ids.contains(&pid))
        })
        .unwrap_or(false);
    let redacted = passcode_locked || is_spoiler;
    let st = state();
    let id = st.next_id("l");
    let created_at_ms = now_unix_ms();
    let item = build_local_item(id, &notif, redacted, created_at_ms);
    let entry = QueueEntry {
        item,
        target: EntryTarget::Local {
            slot: notif.slot,
            peer_id: notif.peer_id,
        },
        privacy_gen,
        reply_state: ReplyState::Idle,
    };
    if st.lock_queue().push(entry) {
        schedule_window_sync(app);
    }
}

/// Shows a safe, realistic sample notification in `"notify-popup"` (used by Settings
/// "Проверить" button). Respects Streamer Mode, App Lock redaction, and Ghost Read.
pub fn show_preview(app: &AppHandle) -> Result<(), UiError> {
    let _ = APP_HANDLE.set(app.clone());
    let Some(tg) = app.try_state::<crate::tg::Telegram>() else {
        return Ok(());
    };
    let snap = tg.settings.snapshot();
    if snap.streamer_mode || crate::tray::notification_epoch().is_none() {
        return Ok(());
    }
    let passcode_locked = app
        .try_state::<crate::vault::AppPasscodeStore>()
        .is_some_and(|s| s.is_locked());
    let privacy_gen = windows_notify::current_privacy_gen();
    let silent = tg.settings.silence_native_sound(false);
    let st = state();
    let id = st.next_id("p");
    let created_at_ms = now_unix_ms();
    let item = if passcode_locked {
        CustomNotificationItem {
            id,
            reply_key: None,
            kind: "chat".to_owned(),
            title: "project_alpha".to_owned(),
            body: "Новое сообщение (приложение заблокировано)".to_owned(),
            attribution: "project_alpha".to_owned(),
            avatar_data_url: None,
            can_reply: false,
            allow_mark_read: false,
            redacted: true,
            silent,
            created_at_ms,
        }
    } else {
        CustomNotificationItem {
            id,
            reply_key: None,
            kind: "chat".to_owned(),
            title: "Команда project_alpha".to_owned(),
            body: "Так выглядят новые уведомления с быстрым ответом и отметкой прочтения ✨"
                .to_owned(),
            attribution: "Предпросмотр".to_owned(),
            avatar_data_url: None,
            can_reply: true,
            allow_mark_read: !snap.ghost_read,
            redacted: false,
            silent,
            created_at_ms,
        }
    };
    let entry = QueueEntry {
        item,
        target: EntryTarget::Preview,
        privacy_gen,
        reply_state: ReplyState::Idle,
    };
    if st.lock_queue().push(entry) {
        schedule_window_sync(app);
    }
    Ok(())
}

/// Returns the current popup notification queue for initial WebView mount.
pub fn bootstrap() -> CustomNotificationSnapshot {
    state().lock_queue().snapshot()
}

/// Resizes and repositions `"notify-popup"` to match its rendered stack height
/// without stealing focus. Hides the window when `height <= 0` and the queue is empty.
pub fn resize(app: &AppHandle, height: f64) -> Result<(), UiError> {
    if !height.is_finite() {
        return Err(UiError::new(
            "NOTIFY_RESIZE_INVALID",
            "popup height must be finite",
        ));
    }
    let st = state();
    if height <= 0.0 {
        if st.is_empty() {
            schedule_window_sync(app);
        }
        return Ok(());
    }
    let clamped = height.clamp(POPUP_MIN_HEIGHT_LOGICAL, POPUP_MAX_HEIGHT_LOGICAL);
    st.set_logical_height(clamped);
    let app_handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let st = state();
        let _guard = st.lock_lifecycle();
        if st.is_empty() {
            if let Some(win) = app_handle.get_webview_window(NOTIFY_WINDOW_LABEL) {
                win32::hide_window(&win);
            }
            return;
        }
        let Some(win) = app_handle.get_webview_window(NOTIFY_WINDOW_LABEL) else {
            return;
        };
        let (area_x, area_y, area_w, area_h, sf) = win32::primary_work_area(&app_handle);
        let (x, y, width, phys_h) = compute_popup_rect(area_x, area_y, area_w, area_h, sf, clamped);
        win32::position_window(&win, x, y, width, phys_h, false);
    });
    Ok(())
}

/// Temporarily toggles `WS_EX_NOACTIVATE` so inline Quick Reply can accept typing,
/// and restores `WS_EX_NOACTIVATE` when closed.
pub fn focus_reply(app: &AppHandle, active: bool) -> Result<(), UiError> {
    let st = state();
    st.reply_focused.store(active, Ordering::Release);
    let app_handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let st = state();
        let _guard = st.lock_lifecycle();
        if let Some(win) = app_handle.get_webview_window(NOTIFY_WINDOW_LABEL) {
            win32::set_reply_focus(&win, active);
        }
    });
    Ok(())
}

/// Clears all popup cards matching a chat/topic view.
pub(crate) fn clear_chat(slot: &str, peer_id: i64, topic_id: Option<i32>) {
    let scope = ToastScope::new(slot.to_owned(), peer_id, topic_id, None);
    if state().lock_queue().clear_scope(&scope) {
        schedule_window_sync_if_initialized();
    }
}

/// Clears popup cards for a chat/topic up to and including `max_msg_id`.
pub(crate) fn clear_chat_up_to(slot: &str, peer_id: i64, topic_id: Option<i32>, max_msg_id: i32) {
    let scope = ToastScope::new(slot.to_owned(), peer_id, topic_id, Some(max_msg_id));
    if state().lock_queue().clear_scope(&scope) {
        schedule_window_sync_if_initialized();
    }
}

/// Advances the privacy generation fence and removes all older popup cards.
pub(crate) fn clear_all(min_gen: u64) {
    let changed = state().lock_queue().clear_all(min_gen);
    if changed || APP_HANDLE.get().and_then(|a| a.get_webview_window(NOTIFY_WINDOW_LABEL)).is_some()
    {
        schedule_window_sync_if_initialized();
    }
}

/// Dismisses all currently visible popup cards and hides the popup window.
pub fn dismiss_all_and_hide() {
    if state().lock_queue().dismiss_all() {
        schedule_window_sync_if_initialized();
    }
}

/// Destroys `"notify-popup"` cleanly on process shutdown.
pub fn shutdown() {
    let st = state();
    st.bump_idle_epoch();
    st.reply_focused.store(false, Ordering::Release);
    st.lock_queue().dismiss_all();
    if let Some(app) = APP_HANDLE.get() {
        let _guard = st.lock_lifecycle();
        if let Some(win) = app.get_webview_window(NOTIFY_WINDOW_LABEL) {
            let _ = win.destroy();
        }
        *st.applied_capture_mode.lock() = None;
    }
}

fn reset_reply_state(id: &str, next_state: ReplyState) {
    let st = state();
    let mut q = st.lock_queue();
    if let Some(entry) = q.entries.iter_mut().find(|e| e.item.id == id) {
        entry.reply_state = next_state;
    }
}

/// Dispatches an interactive card action (`open`, `mark_read`, `reply`, `dismiss`,
/// `dismiss_all`) with strict Rust-side privacy, Ghost Mode, App Lock, and dedup guards.
pub async fn handle_action(
    app: &AppHandle,
    id: String,
    action: String,
    reply_text: Option<String>,
) -> Result<(), UiError> {
    let st = state();
    match action.as_str() {
        "dismiss" => {
            if st.lock_queue().remove_by_id(&id).is_some() {
                schedule_window_sync(app);
            }
            Ok(())
        }
        "dismiss_all" => {
            if st.lock_queue().dismiss_all() {
                schedule_window_sync(app);
            }
            Ok(())
        }
        "open" => {
            let entry = st.lock_queue().remove_by_id(&id);
            if entry.is_some() {
                schedule_window_sync(app);
            }
            match entry.map(|e| e.target) {
                Some(EntryTarget::Chat {
                    slot,
                    peer_id,
                    topic_id,
                    ..
                }) => {
                    crate::tray::dispatch_shell_action(
                        app,
                        crate::tray::ShellAction::OpenPeer {
                            slot,
                            peer_id,
                            topic_id,
                        },
                        true,
                    );
                }
                Some(EntryTarget::Local {
                    slot: Some(slot),
                    peer_id: Some(peer_id),
                }) => {
                    crate::tray::dispatch_shell_action(
                        app,
                        crate::tray::ShellAction::OpenPeer {
                            slot,
                            peer_id,
                            topic_id: None,
                        },
                        true,
                    );
                }
                _ => {
                    crate::tray::show_main(app);
                }
            }
            Ok(())
        }
        "mark_read" => {
            let entry = {
                let q = st.lock_queue();
                q.entries.iter().find(|e| e.item.id == id).cloned()
            };
            let Some(entry) = entry else {
                return Ok(());
            };
            if matches!(entry.target, EntryTarget::Preview) {
                if st.lock_queue().remove_by_id(&id).is_some() {
                    schedule_window_sync(app);
                }
                return Ok(());
            }
            let EntryTarget::Chat {
                slot,
                peer_id,
                topic_id,
                message_id,
                ..
            } = entry.target
            else {
                return Err(UiError::new(
                    "NOTIFY_ACTION_INVALID",
                    "mark_read is only available for chat notifications",
                ));
            };
            if entry.item.redacted || !entry.item.allow_mark_read {
                return Err(UiError::new(
                    "NOTIFY_ACTION_DENIED",
                    "mark_read is disabled for this notification",
                ));
            }
            let tg = app
                .try_state::<crate::tg::Telegram>()
                .ok_or_else(|| UiError::internal("Telegram state unavailable"))?;
            if !windows_notify::can_execute_chat_action_fields(
                app,
                &tg,
                &slot,
                peer_id,
                entry.item.redacted,
                entry.privacy_gen,
                true,
            ) {
                return Err(UiError::new(
                    "NOTIFY_ACTION_DENIED",
                    "mark_read blocked by current privacy or lock settings",
                ));
            }
            if windows_notify::wait_for_slot_ready_fields(
                app,
                &tg,
                &slot,
                peer_id,
                entry.item.redacted,
                entry.privacy_gen,
                true,
            )
            .await
                != windows_notify::SlotReady::Ready
            {
                return Err(UiError::new(
                    "NOTIFY_ACTION_UNAVAILABLE",
                    "account unavailable for mark_read",
                ));
            }
            if let Some(tid) = topic_id {
                crate::forum::mark_topic_read(&tg, Some(&slot), peer_id, tid, message_id).await?;
            } else {
                crate::chats::mark_read(&tg, Some(&slot), peer_id).await?;
            }
            windows_notify::clear_chat_up_to(&slot, peer_id, topic_id, message_id);
            Ok(())
        }
        "reply" => {
            let trimmed = reply_text.as_deref().unwrap_or("").trim();
            if trimmed.is_empty() {
                return Err(UiError::new("NOTIFY_REPLY_EMPTY", "reply text is empty"));
            }
            if trimmed.chars().count() > MAX_REPLY_CHARS {
                return Err(UiError::new(
                    "NOTIFY_REPLY_TOO_LONG",
                    format!("reply exceeds {MAX_REPLY_CHARS} characters"),
                ));
            }
            let reply = trimmed.to_owned();

            // Check target and atomically claim ReplyState::InFlight to prevent duplicates.
            let entry = {
                let mut q = st.lock_queue();
                let slot_entry = q.reply_target(&id)?;
                if matches!(slot_entry.target, EntryTarget::Preview) {
                    if slot_entry.item.redacted || !slot_entry.item.can_reply {
                        return Err(UiError::new(
                            "NOTIFY_ACTION_DENIED",
                            "reply is disabled for this notification",
                        ));
                    }
                    let removed = q.remove_by_id(&id);
                    drop(q);
                    if removed.is_some() {
                        schedule_window_sync(app);
                    }
                    return Ok(());
                }
                if slot_entry.item.redacted || !slot_entry.item.can_reply {
                    return Err(UiError::new(
                        "NOTIFY_ACTION_DENIED",
                        "reply is disabled for this notification",
                    ));
                }
                if slot_entry.reply_state != ReplyState::Idle {
                    return Err(UiError::new(
                        "NOTIFY_REPLY_IN_FLIGHT",
                        "reply is already sending",
                    ));
                }
                slot_entry.reply_state = ReplyState::InFlight;
                slot_entry.clone()
            };

            let EntryTarget::Chat {
                slot,
                peer_id,
                topic_id,
                ..
            } = entry.target
            else {
                reset_reply_state(&id, ReplyState::Idle);
                return Err(UiError::new(
                    "NOTIFY_ACTION_INVALID",
                    "reply is only available for chat notifications",
                ));
            };

            let Some(tg) = app.try_state::<crate::tg::Telegram>() else {
                reset_reply_state(&id, ReplyState::Idle);
                return Err(UiError::internal("Telegram state unavailable"));
            };
            if !windows_notify::can_execute_chat_action_fields(
                app,
                &tg,
                &slot,
                peer_id,
                entry.item.redacted,
                entry.privacy_gen,
                false,
            ) {
                reset_reply_state(&id, ReplyState::Idle);
                return Err(UiError::new(
                    "NOTIFY_ACTION_DENIED",
                    "reply blocked by current privacy or lock settings",
                ));
            }
            if windows_notify::wait_for_slot_ready_fields(
                app,
                &tg,
                &slot,
                peer_id,
                entry.item.redacted,
                entry.privacy_gen,
                false,
            )
            .await
                != windows_notify::SlotReady::Ready
            {
                reset_reply_state(&id, ReplyState::Idle);
                return Err(UiError::new(
                    "NOTIFY_ACTION_UNAVAILABLE",
                    "account unavailable for quick reply",
                ));
            }

            match crate::chats::send_message_with_options(
                &tg,
                Some(&slot),
                peer_id,
                &reply,
                None,
                false,
                None,
                topic_id,
                false,
            )
            .await
            {
                Ok(_) => {
                    reset_reply_state(&id, ReplyState::Done);
                    if st.lock_queue().remove_by_id(&id).is_some() {
                        schedule_window_sync(app);
                    }
                    Ok(())
                }
                Err(err) => {
                    reset_reply_state(&id, ReplyState::Idle);
                    Err(err)
                }
            }
        }
        _ => Err(UiError::new(
            "NOTIFY_ACTION_INVALID",
            "unsupported notification popup action",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn sample_chat(slot: &str, peer_id: i64, topic_id: Option<i32>, message_id: i32) -> ChatNotification {
        ChatNotification {
            slot: slot.to_owned(),
            peer_id,
            topic_id,
            message_id,
            title: format!("Peer {peer_id}"),
            body: format!("Message #{message_id}"),
            attribution: "Work".to_owned(),
            avatar_path: Some(PathBuf::from("fake-avatar.jpg")),
            can_reply: true,
            allow_mark_read: true,
            redacted: false,
            silent: false,
        }
    }

    fn make_chat_entry(
        id: &str,
        notif: &ChatNotification,
        avatar: Option<String>,
        privacy_gen: u64,
    ) -> QueueEntry {
        QueueEntry {
            item: build_chat_item(id.to_owned(), notif, avatar, 1_700_000_000_000),
            target: EntryTarget::Chat {
                slot: notif.slot.clone(),
                peer_id: notif.peer_id,
                topic_id: notif.topic_id,
                message_id: notif.message_id,
                group_key: windows_notify::toast_group_key(
                    &notif.slot,
                    notif.peer_id,
                    notif.topic_id,
                ),
            },
            privacy_gen,
            reply_state: ReplyState::Idle,
        }
    }

    #[test]
    fn replacement_inherits_only_the_draft_and_rejects_late_actions_and_avatars() {
        let mut q = NotificationQueue::new();
        let mut n = sample_chat("s1", 4, None, 1);
        q.push(make_chat_entry("first", &n, None, 1));
        n.message_id += 1;
        q.push(make_chat_entry("next", &n, None, 1));
        assert!(q.reply_target("first").is_err());
        assert!(!q.attach_avatar("first", "stale".into()));
        let card = &q.entries[0].item;
        assert_eq!(card.id, "next");
        assert_eq!(card.reply_key.as_deref(), Some("first"));
        assert_eq!(card.avatar_data_url, None);
        assert!(q.attach_avatar("next", "fresh".into()));
        n.redacted = true;
        q.push(make_chat_entry("private", &n, None, 1));
        assert_eq!(q.entries[0].item.reply_key, None);
        assert!(!q.attach_avatar("private", "hidden".into()));
    }

    #[test]
    fn queue_caps_at_four_and_dedups_same_chat_and_general_topic() {
        let mut q = NotificationQueue::new();
        for peer in 1..=6 {
            let n = sample_chat("s1", peer, None, peer as i32 * 10);
            assert!(q.push(make_chat_entry(&format!("id{peer}"), &n, None, 1)));
        }
        assert_eq!(q.snapshot().items.len(), MAX_VISIBLE_ITEMS);
        let ids: Vec<&str> = q.entries.iter().map(|e| e.item.id.as_str()).collect();
        assert_eq!(ids, vec!["id6", "id5", "id4", "id3"]);

        // New message in the General topic of peer 4 replaces peer 4's card rather than duplicating.
        let general_update = sample_chat("s1", 4, Some(crate::forum::GENERAL_TOPIC), 99);
        assert!(q.push(make_chat_entry("id4_gen", &general_update, None, 1)));
        let ids_after: Vec<&str> = q.entries.iter().map(|e| e.item.id.as_str()).collect();
        assert_eq!(ids_after, vec!["id4_gen", "id6", "id5", "id3"]);

        // A distinct forum topic of peer 4 does NOT replace the General card.
        let topic_msg = sample_chat("s1", 4, Some(777), 101);
        assert!(q.push(make_chat_entry("id4_t777", &topic_msg, None, 1)));
        let ids_topic: Vec<&str> = q.entries.iter().map(|e| e.item.id.as_str()).collect();
        assert_eq!(ids_topic, vec!["id4_t777", "id4_gen", "id6", "id5"]);
    }

    #[test]
    fn redaction_strips_avatar_reply_mark_read_and_content() {
        let mut n = sample_chat("s1", 42, None, 7);
        n.title = "Secret Person".to_owned();
        n.body = "Confidential code 1234".to_owned();
        n.redacted = true;
        n.can_reply = true;
        n.allow_mark_read = true;

        let item = build_chat_item(
            "r1".to_owned(),
            &n,
            Some("data:image/jpeg;base64,AAAA".to_owned()),
            1234,
        );
        assert!(item.redacted);
        assert_eq!(item.title, "project_alpha");
        assert_eq!(item.body, "Новое сообщение");
        assert_eq!(item.attribution, "project_alpha");
        assert_eq!(item.avatar_data_url, None);
        assert!(!item.can_reply);
        assert!(!item.allow_mark_read);

        // App-lock specific message is preserved through display_text().
        n.body = "Новое сообщение (приложение заблокировано)".to_owned();
        let locked = build_chat_item("r2".to_owned(), &n, None, 1234);
        assert_eq!(locked.body, "Новое сообщение (приложение заблокировано)");
    }

    #[test]
    fn clear_chat_and_clear_chat_up_to_match_slot_topic_and_watermark() {
        let mut q = NotificationQueue::new();
        q.push(make_chat_entry("g1", &sample_chat("s1", -10, None, 15), None, 1));
        q.push(make_chat_entry("t8", &sample_chat("s1", -10, Some(8), 20), None, 1));
        q.push(make_chat_entry("t9", &sample_chat("s1", -10, Some(9), 25), None, 1));
        q.push(make_chat_entry("other", &sample_chat("s2", -10, None, 10), None, 1));

        // Clear topic 8 up to message 19 -> nothing cleared (t8 is message 20).
        let s_below = ToastScope::new("s1".into(), -10, Some(8), Some(19));
        assert!(!q.clear_scope(&s_below));
        assert_eq!(q.entries.len(), 4);

        // Clear topic 8 up to message 20 -> only t8 removed.
        let s_exact = ToastScope::new("s1".into(), -10, Some(8), Some(20));
        assert!(q.clear_scope(&s_exact));
        let ids: Vec<&str> = q.entries.iter().map(|e| e.item.id.as_str()).collect();
        assert_eq!(ids, vec!["other", "t9", "g1"]);

        // Clear whole peer -10 on slot s1 (no topic filter, no max_msg_id) -> removes g1 & t9, keeps s2.
        let s_whole = ToastScope::new("s1".into(), -10, None, None);
        assert!(q.clear_scope(&s_whole));
        let ids_final: Vec<&str> = q.entries.iter().map(|e| e.item.id.as_str()).collect();
        assert_eq!(ids_final, vec!["other"]);
    }

    #[test]
    fn privacy_gen_fence_drops_stale_entries_after_clear_all() {
        let mut q = NotificationQueue::new();
        assert!(q.push(make_chat_entry("old1", &sample_chat("s1", 1, None, 1), None, 2)));
        assert!(q.clear_all(3));
        assert!(q.is_empty());

        // Stale in-flight notification carrying privacy_gen 2 must be rejected.
        assert!(!q.push(make_chat_entry("stale", &sample_chat("s1", 2, None, 2), None, 2)));
        assert!(q.is_empty());

        // Fresh notification carrying privacy_gen 3 succeeds.
        assert!(q.push(make_chat_entry("fresh", &sample_chat("s1", 3, None, 3), None, 3)));
        assert_eq!(q.entries.len(), 1);
        assert_eq!(q.entries[0].item.id, "fresh");
    }

    #[test]
    fn compute_popup_rect_clamps_height_and_scales_bottom_right() {
        // 1920x1040 work area (40px taskbar), 150% DPI, requested 200 logical px.
        let (x, y, w, h) = compute_popup_rect(0, 0, 1920, 1040, 1.5, 200.0);
        assert_eq!(w, (376.0 * 1.5_f64).round() as i32);
        assert_eq!(h, (200.0 * 1.5_f64).round() as i32);
        let margin = (16.0 * 1.5_f64).round() as i32;
        assert_eq!(x, 1920 - w - margin);
        assert_eq!(y, 1040 - h - margin);

        // Excessive height clamps to POPUP_MAX_HEIGHT_LOGICAL; tiny clamps to POPUP_MIN_HEIGHT_LOGICAL.
        let (_, _, _, h_max) = compute_popup_rect(0, 0, 1920, 1080, 1.0, 9999.0);
        assert_eq!(h_max, POPUP_MAX_HEIGHT_LOGICAL as i32);
        let (_, _, _, h_min) = compute_popup_rect(0, 0, 1920, 1080, 1.0, 10.0);
        assert_eq!(h_min, POPUP_MIN_HEIGHT_LOGICAL as i32);
    }

    #[test]
    fn read_avatar_data_url_encodes_valid_image_and_rejects_oversized_or_non_image() {
        let dir = std::env::temp_dir().join(format!("alpha-notify-avatar-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let png_path = dir.join("av.png");
        let png_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
        std::fs::write(&png_path, png_bytes).unwrap();
        let url = read_avatar_data_url(&png_path).expect("valid png");
        assert!(url.starts_with("data:image/png;base64,"));

        let txt_path = dir.join("notes.txt");
        std::fs::write(&txt_path, b"hello world").unwrap();
        assert_eq!(read_avatar_data_url(&txt_path), None);

        let huge_path = dir.join("huge.jpg");
        let mut huge = vec![0xFF, 0xD8, 0xFF];
        huge.resize(MAX_AVATAR_BYTES + 1, 0);
        std::fs::write(&huge_path, &huge).unwrap();
        assert_eq!(read_avatar_data_url(&huge_path), None);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
