//! Tray mode: closing the window destroys the WebView, the app lives on.
//!
//! The Telegram connection and the update task live in Rust state, so the
//! WebView (~65 MB of the footprint) is only needed while a window is on
//! screen. Closing the window drops it entirely; the tray icon brings a fresh
//! one back, and the frontend reloads its state from the backend.

use tauri::{
    AppHandle, Emitter, Manager, Runtime,
    menu::{CheckMenuItem, Menu, MenuBuilder, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};
#[cfg(windows)]
use {
    crate::tray_badge::{self, Appearance, SIDE, TrayStatus},
    std::{
        sync::Mutex,
        time::{Duration, Instant},
    },
    tauri::image::Image,
};

/// Set once the icon is up; without it closing the window must quit.
static AVAILABLE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn available() -> bool {
    AVAILABLE.load(std::sync::atomic::Ordering::Relaxed)
}

/// Command-line flag for starting into the tray (used by autostart).
pub const MINIMIZED_ARG: &str = "--minimized";
pub const ACTION_ARG_PREFIX: &str = "--action=";

/// Structured action routed from Windows Jump List / Tray context menu into the main WebView.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ShellAction {
    OpenSaved,
    SwitchAccount { slot: String },
    ToggleGhost,
    ToggleStreamer,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayAccountEntry {
    pub slot: String,
    pub name: String,
    pub unread: u32,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct TrayMenuState {
    accounts: Vec<TrayAccountEntry>,
    active_slot: String,
    ghost_mode: bool,
    streamer_mode: bool,
}

static TRAY_MENU_STATE: std::sync::Mutex<Option<TrayMenuState>> = std::sync::Mutex::new(None);
static PENDING_SHELL_ACTIONS: std::sync::Mutex<Vec<ShellAction>> = std::sync::Mutex::new(Vec::new());
const MAX_PENDING_SHELL_ACTIONS: usize = 16;

/// Parses a `--action=...` CLI argument (used by Windows Taskbar Jump List tasks).
pub fn parse_action_from_args<I, S>(args: I) -> Option<ShellAction>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    for raw in args {
        let s = raw.as_ref();
        if let Some(val) = s.strip_prefix(ACTION_ARG_PREFIX) {
            return match val {
                "saved" => Some(ShellAction::OpenSaved),
                "toggle-ghost" => Some(ShellAction::ToggleGhost),
                "toggle-streamer" => Some(ShellAction::ToggleStreamer),
                _ => None,
            };
        }
    }
    None
}

/// Dispatches a tray or Jump List action: always appends to the FIFO `PENDING_SHELL_ACTIONS`
/// queue and notifies any live main window to drain sequentially after enforcing app-lock state.
/// Never flips native `STREAMER_MODE` directly before frontend lock authorization.
pub fn dispatch_shell_action<R: Runtime>(app: &AppHandle<R>, action: ShellAction, bring_to_front: bool) {
    if let Ok(mut pending) = PENDING_SHELL_ACTIONS.lock() {
        if pending.len() >= MAX_PENDING_SHELL_ACTIONS {
            pending.remove(0);
        }
        pending.push(action);
    }
    if bring_to_front || app.get_webview_window(MAIN).is_none() {
        show_main(app);
    }
    if let Some(window) = app.get_webview_window(MAIN) {
        let _ = window.emit("shell-action-pending", ());
    }
}

#[tauri::command]
pub fn take_pending_shell_action() -> Vec<ShellAction> {
    PENDING_SHELL_ACTIONS
        .lock()
        .map(|mut q| std::mem::take(&mut *q))
        .unwrap_or_default()
}

fn build_tray_menu<R: Runtime>(app: &AppHandle<R>, state: Option<&TrayMenuState>) -> tauri::Result<Menu<R>> {
    let open = MenuItem::with_id(app, "open", "Открыть project_alpha", true, None::<&str>)?;
    let saved = MenuItem::with_id(app, "saved", "Избранное", true, None::<&str>)?;
    let mut builder = MenuBuilder::new(app).item(&open).item(&saved);

    if let Some(st) = state {
        if !st.accounts.is_empty() {
            builder = builder.separator();
            for (idx, acc) in st.accounts.iter().take(16).enumerate() {
                let prefix = if acc.slot == st.active_slot { "● " } else { "   " };
                let label = if st.streamer_mode {
                    format!("{prefix}Аккаунт {}", idx + 1)
                } else if acc.unread > 0 {
                    format!("{prefix}{} ({})", acc.name, acc.unread)
                } else {
                    format!("{prefix}{}", acc.name)
                };
                let id = format!("acc:{}", acc.slot);
                let item = MenuItem::with_id(app, id, label, true, None::<&str>)?;
                builder = builder.item(&item);
            }
        }
        builder = builder.separator();
        let ghost = CheckMenuItem::with_id(app, "toggle_ghost", "Ghost Мод", true, st.ghost_mode, None::<&str>)?;
        let streamer = CheckMenuItem::with_id(
            app,
            "toggle_streamer",
            "Режим стримера",
            true,
            st.streamer_mode,
            None::<&str>,
        )?;
        builder = builder.item(&ghost).item(&streamer);
    } else {
        builder = builder.separator();
        let ghost = CheckMenuItem::with_id(app, "toggle_ghost", "Ghost Мод", true, false, None::<&str>)?;
        let streamer = CheckMenuItem::with_id(
            app,
            "toggle_streamer",
            "Режим стримера",
            true,
            STREAMER_MODE.load(std::sync::atomic::Ordering::Relaxed),
            None::<&str>,
        )?;
        builder = builder.item(&ghost).item(&streamer);
    }

    let quit = MenuItem::with_id(app, "quit", "Выход", true, None::<&str>)?;
    builder.separator().item(&quit).build()
}

#[tauri::command]
pub fn sync_tray_menu<R: Runtime>(
    app: AppHandle<R>,
    accounts: Vec<TrayAccountEntry>,
    active_slot: String,
    ghost_mode: bool,
    streamer_mode: bool,
) -> Result<(), crate::error::UiError> {
    let next = TrayMenuState {
        accounts: accounts.into_iter().take(16).collect(),
        active_slot,
        ghost_mode,
        streamer_mode,
    };
    let changed = {
        let mut guard = TRAY_MENU_STATE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.as_ref() == Some(&next) {
            false
        } else {
            *guard = Some(next.clone());
            true
        }
    };
    if !changed || !available() {
        return Ok(());
    }
    static REBUILD_PENDING: std::sync::atomic::AtomicBool =
        std::sync::atomic::AtomicBool::new(false);
    if REBUILD_PENDING.swap(true, std::sync::atomic::Ordering::AcqRel) {
        return Ok(());
    }
    let handle = app.clone();
    let dispatch = app.run_on_main_thread(move || {
        REBUILD_PENDING.store(false, std::sync::atomic::Ordering::Release);
        let latest = TRAY_MENU_STATE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        if let (Some(tray), Some(state)) = (handle.tray_by_id(MAIN), latest.as_ref()) {
            if let Ok(menu) = build_tray_menu(&handle, Some(state)) {
                let _ = tray.set_menu(Some(menu));
            }
        }
    });
    if dispatch.is_err() {
        REBUILD_PENDING.store(false, std::sync::atomic::Ordering::Release);
    }
    Ok(())
}

/// Label of the main window, as given by the first entry in `tauri.conf.json`.
const MAIN: &str = "main";

#[cfg(windows)]
const APPEARANCE_FILE: &str = "desktop-appearance.json";

#[cfg(windows)]
static TRAY_ICON_DIRTY: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[cfg(windows)]
static WINDOW_ICON_DIRTY: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[cfg(windows)]
static TASKBAR_BADGE_DIRTY: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(true);

#[cfg(windows)]
struct DesktopStatus {
    tray: Mutex<TrayStatus>,
    persisted: Mutex<Option<Appearance>>,
    appearance_write: Mutex<()>,
}

#[cfg(windows)]
fn needs_appearance_persist(persisted: Option<Appearance>, requested: Appearance) -> bool {
    persisted != Some(requested)
}

#[cfg(windows)]
fn should_report_appearance_applied(
    tray_applied: bool,
    tray_available: bool,
    window_applied: bool,
    badge_initial_ok: bool,
    badge_retry_ok: Option<bool>,
) -> bool {
    let tray_ok = tray_applied || !tray_available;
    let badge_ok = badge_initial_ok || badge_retry_ok.unwrap_or(false);
    tray_ok && window_applied && badge_ok
}

#[cfg(windows)]
#[derive(serde::Deserialize, serde::Serialize)]
struct AppearanceFile {
    accent: String,
    light: bool,
    icon: String,
    tint: Option<String>,
    gradient: Option<[String; 2]>,
}

#[cfg(windows)]
fn restore_appearance<R: Runtime>(app: &AppHandle<R>) -> Option<Appearance> {
    let path = app.path().app_config_dir().ok()?.join(APPEARANCE_FILE);
    let bytes = std::fs::read(path).ok()?;
    let saved: AppearanceFile = serde_json::from_slice(&bytes).ok()?;
    Appearance::parse(&saved.accent, saved.light, &saved.icon)?
        .with_tint(saved.tint.as_deref(), saved.gradient.as_ref())
}

/// Creates the one and only tray icon. Called once from `setup`.
pub fn init<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let unread = unread_total();
    #[cfg(windows)]
    let status = {
        let mut status = TrayStatus::new(unread);
        let restored = restore_appearance(app);
        if let Some(appearance) = restored {
            status.appearance = appearance;
        } else {
            status.appearance.light =
                crate::windows_shell::windows_apps_use_light_theme().unwrap_or(false);
        }
        app.manage(DesktopStatus {
            tray: Mutex::new(status),
            persisted: Mutex::new(restored),
            appearance_write: Mutex::new(()),
        });
        status
    };
    let menu = build_tray_menu(app, None)?;

    let build_tray = || {
        TrayIconBuilder::with_id(MAIN)
            .tooltip(tooltip(unread))
            .menu(&menu)
            // Left click opens the window; the menu is for the right button only.
            .show_menu_on_left_click(false)
            .on_menu_event(|app, event| {
                let id = event.id().as_ref();
                match id {
                    "open" => show_main(app),
                    "saved" => dispatch_shell_action(app, ShellAction::OpenSaved, true),
                    "toggle_ghost" => dispatch_shell_action(app, ShellAction::ToggleGhost, false),
                    "toggle_streamer" => dispatch_shell_action(app, ShellAction::ToggleStreamer, false),
                    // A real exit: `Some` code is not stopped by `prevent_exit`.
                    "quit" => app.exit(0),
                    _ if id.starts_with("acc:") => {
                        let slot = id.trim_start_matches("acc:").to_string();
                        if !slot.is_empty() {
                            dispatch_shell_action(app, ShellAction::SwitchAccount { slot }, true);
                        }
                    }
                    _ => {}
                }
            })
            .on_tray_icon_event(|tray, event| {
                if let TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } = event
                {
                    show_main(tray.app_handle());
                }
            })
    };
    #[cfg(windows)]
    {
        let primary = build_tray()
            .icon(native_image(tray_badge::tray_pixels(
                status.unread,
                status.frame,
                status.appearance,
            )))
            .build(app);
        if let Err(primary_err) = primary {
            tracing::warn!(%primary_err, "primary Windows tray icon build failed; retrying with default window icon");
            let fallback = if let Some(icon) = app.default_window_icon() {
                build_tray().icon(icon.clone())
            } else {
                build_tray()
            };
            fallback.build(app)?;
        }
    }
    #[cfg(not(windows))]
    {
        let tray = if let Some(icon) = app.default_window_icon() {
            build_tray().icon(icon.clone())
        } else {
            build_tray()
        };
        tray.build(app)?;
    }
    AVAILABLE.store(true, std::sync::atomic::Ordering::Relaxed);
    Ok(())
}

/// Russian plural for the unread tooltip: «1 непрочитанное сообщение»,
/// «2 непрочитанных сообщения», «5 непрочитанных сообщений» (and the
/// 11–14 / 111–114 exceptions that take the many form).
fn unread_tip(n: u32) -> String {
    let mod10 = n % 10;
    let mod100 = n % 100;
    let (adj, noun) = if mod10 == 1 && mod100 != 11 {
        ("непрочитанное", "сообщение")
    } else if (2..=4).contains(&mod10) && !(12..=14).contains(&mod100) {
        ("непрочитанных", "сообщения")
    } else {
        ("непрочитанных", "сообщений")
    };
    format!("project_alpha — {n} {adj} {noun}")
}

static STREAMER_MODE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Toggles tray unread-count masking when Streamer / Privacy Mode is active.
pub fn set_streamer_mode<R: Runtime>(app: &AppHandle<R>, enabled: bool) {
    let prev = STREAMER_MODE.swap(enabled, std::sync::atomic::Ordering::SeqCst);
    if prev != enabled {
        refresh_unread(app);
    }
}

fn unread_total() -> u32 {
    if STREAMER_MODE.load(std::sync::atomic::Ordering::Relaxed) {
        return 0;
    }
    crate::mem::UNREAD.load(std::sync::atomic::Ordering::Relaxed)
}

fn tooltip(unread: u32) -> String {
    if unread == 0 || STREAMER_MODE.load(std::sync::atomic::Ordering::Relaxed) {
        "project_alpha".to_owned()
    } else {
        unread_tip(unread)
    }
}

/// The database-backed total is shared by the tray and the taskbar.
pub fn refresh_unread<R: Runtime>(app: &AppHandle<R>) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let unread = unread_total();
        #[cfg(windows)]
        {
            if let Some(status) = change_status(&handle, |status| {
                status.set_unread(unread)
                    || TRAY_ICON_DIRTY.load(std::sync::atomic::Ordering::Relaxed)
                    || WINDOW_ICON_DIRTY.load(std::sync::atomic::Ordering::Relaxed)
                    || TASKBAR_BADGE_DIRTY.load(std::sync::atomic::Ordering::Relaxed)
            }) {
                set_tray_pixels(&handle, status);
                if let Some(window) = handle.get_webview_window(MAIN) {
                    if WINDOW_ICON_DIRTY.load(std::sync::atomic::Ordering::Relaxed) {
                        let _ = set_window_pixels(&window, status);
                    }
                    let _ = apply_taskbar_badge(&window, status);
                } else {
                    TASKBAR_BADGE_DIRTY.store(true, std::sync::atomic::Ordering::Relaxed);
                }
            } else {
                return;
            }
        }
        if let Some(tray) = handle.tray_by_id(MAIN) {
            let _ = tray.set_tooltip(Some(tooltip(unread)));
        }
    });
}

#[cfg(windows)]
fn change_status<R: Runtime>(
    app: &AppHandle<R>,
    change: impl FnOnce(&mut TrayStatus) -> bool,
) -> Option<TrayStatus> {
    let state = app.try_state::<DesktopStatus>()?;
    let mut status = state
        .tray
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    change(&mut status).then_some(*status)
}

#[cfg(windows)]
fn native_image(pixels: Vec<u8>) -> Image<'static> {
    Image::new_owned(pixels, SIDE as u32, SIDE as u32)
}

#[cfg(windows)]
fn set_tray_pixels<R: Runtime>(app: &AppHandle<R>, status: TrayStatus) -> bool {
    let applied = app.tray_by_id(MAIN).is_some_and(|tray| {
        let image = native_image(tray_badge::tray_pixels(
            status.unread,
            status.frame,
            status.appearance,
        ));
        match tray.set_icon(Some(image)) {
            Ok(()) => true,
            Err(error) => {
                tracing::debug!(%error, "could not update the Windows tray icon");
                false
            }
        }
    });
    TRAY_ICON_DIRTY.store(!applied, std::sync::atomic::Ordering::Relaxed);
    applied
}

#[cfg(windows)]
fn apply_taskbar_badge<R: Runtime>(window: &tauri::WebviewWindow<R>, status: TrayStatus) -> bool {
    let applied = window
        .set_overlay_icon(
            tray_badge::overlay_pixels(status.unread, status.appearance).map(native_image),
        )
        .is_ok();
    TASKBAR_BADGE_DIRTY.store(!applied, std::sync::atomic::Ordering::Relaxed);
    applied
}

#[cfg(windows)]
fn set_window_pixels<R: Runtime>(window: &tauri::WebviewWindow<R>, status: TrayStatus) -> bool {
    let pixels = tray_badge::window_pixels(status.appearance);
    let native_ok = window
        .hwnd()
        .ok()
        .is_some_and(|hwnd| {
            crate::windows_shell::set_taskbar_icon_rgba(hwnd, &pixels, SIDE as u32).is_ok()
        });
    let tauri_ok = match window.set_icon(native_image(pixels)) {
        Ok(()) => true,
        Err(error) => {
            tracing::warn!(%error, "could not update the Windows window icon");
            false
        }
    };
    let applied = native_ok && tauri_ok;
    WINDOW_ICON_DIRTY.store(!applied, std::sync::atomic::Ordering::Relaxed);
    applied
}

/// Saves the applied CSS accent and icon shape for the next tray-only start.
/// The command invokes this off the UI thread because config writes are durable.
#[cfg(windows)]
pub fn set_appearance<R: Runtime>(
    app: &AppHandle<R>,
    appearance: Appearance,
) -> Result<(), crate::error::UiError> {
    use crate::error::UiError;

    let path = app
        .path()
        .app_config_dir()
        .map_err(|error| UiError::internal(error.to_string()))?
        .join(APPEARANCE_FILE);
    let saved = AppearanceFile {
        accent: appearance.hex(),
        light: appearance.light,
        icon: appearance.icon.name().to_owned(),
        tint: Some(appearance.tint.name().to_owned()),
        gradient: appearance.gradient_hex(),
    };
    let bytes = serde_json::to_vec(&saved).map_err(|error| UiError::internal(error.to_string()))?;
    let Some(state) = app.try_state::<DesktopStatus>() else {
        crate::config::write_private_json(&path, &bytes)
            .map_err(|error| UiError::internal(error.to_string()))?;
        return Ok(());
    };
    let write = state
        .appearance_write
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let persisted = *state
        .persisted
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if needs_appearance_persist(persisted, appearance) {
        crate::config::write_private_json(&path, &bytes)
            .map_err(|error| UiError::internal(error.to_string()))?;
        *state
            .persisted
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(appearance);
    }
    let _ = change_status(app, |status| {
        let changed = status.appearance != appearance;
        status.appearance = appearance;
        changed
    });
    drop(write);

    // The blocking command must acknowledge the shell update, including on a
    // retry with the same appearance already written to disk.
    let (completed, outcome) = std::sync::mpsc::sync_channel(1);
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let result = change_status(&handle, |_| true).map(|status| {
            let tray_applied = set_tray_pixels(&handle, status);
            let mut window_applied = true;
            let mut badge_initial_ok = true;
            let mut needs_badge_retry = false;
            if let Some(window) = handle.get_webview_window(MAIN) {
                window_applied = set_window_pixels(&window, status);
                let badge_applied = apply_taskbar_badge(&window, status);
                if !badge_applied && window.is_visible().unwrap_or(false) {
                    badge_initial_ok = false;
                    needs_badge_retry = true;
                }
            }
            (
                tray_applied,
                available(),
                window_applied,
                badge_initial_ok,
                needs_badge_retry,
            )
        });
        let _ = completed.send(result);
    })
    .map_err(UiError::internal)?;
    let Some((tray_applied, tray_available, window_applied, badge_initial_ok, needs_badge_retry)) =
        outcome.recv_timeout(Duration::from_secs(2)).map_err(UiError::internal)?
    else {
        return Err(UiError::new("TRAY_UPDATE_FAILED", "Windows did not apply the tray icon"));
    };
    let badge_retry_ok = if needs_badge_retry {
        std::thread::sleep(Duration::from_millis(250));
        let (retry_tx, retry_rx) = std::sync::mpsc::sync_channel(1);
        let retry_handle = app.clone();
        app.run_on_main_thread(move || {
            let ok = match (
                retry_handle.get_webview_window(MAIN),
                change_status(&retry_handle, |_| true),
            ) {
                (Some(window), Some(latest)) => apply_taskbar_badge(&window, latest),
                (None, _) => true,
                _ => false,
            };
            let _ = retry_tx.send(ok);
        })
        .map_err(UiError::internal)?;
        Some(
            retry_rx
                .recv_timeout(Duration::from_secs(2))
                .map_err(UiError::internal)?,
        )
    } else {
        None
    };
    if !should_report_appearance_applied(
        tray_applied,
        tray_available,
        window_applied,
        badge_initial_ok,
        badge_retry_ok,
    ) {
        return Err(UiError::new("TRAY_UPDATE_FAILED", "Windows did not apply the tray icon"));
    }
    Ok(())
}

#[cfg(windows)]
fn animations_enabled() -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        SPI_GETCLIENTAREAANIMATION, SystemParametersInfoW,
    };
    let mut enabled: i32 = 0;
    // SPI_GETCLIENTAREAANIMATION writes one Win32 BOOL into the supplied pointer.
    let success = unsafe {
        SystemParametersInfoW(
            SPI_GETCLIENTAREAANIMATION,
            0,
            (&mut enabled as *mut i32).cast(),
            0,
        )
    };
    success != 0 && enabled != 0
}

/// One short tray pulse for a fresh notification, including in tray-only mode.
#[cfg(windows)]
pub fn pulse<R: Runtime>(app: &AppHandle<R>) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if !available() || !animations_enabled() {
            return;
        }
        let Some(status) = change_status(&handle, |status| status.begin_pulse(Instant::now()))
        else {
            return;
        };
        set_tray_pixels(&handle, status);
        tauri::async_runtime::spawn(async move {
            for delay in [65, 110, 150] {
                tokio::time::sleep(Duration::from_millis(delay)).await;
                let frame_handle = handle.clone();
                if handle
                    .run_on_main_thread(move || {
                        if let Some(status) =
                            change_status(&frame_handle, TrayStatus::advance_pulse)
                        {
                            set_tray_pixels(&frame_handle, status);
                        }
                    })
                    .is_err()
                {
                    let _ = change_status(&handle, |s| {
                        while s.advance_pulse() {}
                        true
                    });
                    break;
                }
            }
        });
    });
}

fn show_window<R: Runtime>(window: &tauri::WebviewWindow<R>) {
    #[cfg(windows)]
    if let Some(status) = change_status(window.app_handle(), |_| true) {
        set_window_pixels(window, status);
    }
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    crate::mem::wake();
    #[cfg(windows)]
    {
        // The taskbar button is registered asynchronously when a new window is shown:
        // re-apply both ICON_BIG and any unread badge overlay after registration settles.
        let window = window.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(250)).await;
            let badge_window = window.clone();
            let _ = window.run_on_main_thread(move || {
                if let Some(status) = change_status(badge_window.app_handle(), |_| true) {
                    set_window_pixels(&badge_window, status);
                    if unread_total() != 0
                        || TASKBAR_BADGE_DIRTY.load(std::sync::atomic::Ordering::Relaxed)
                    {
                        apply_taskbar_badge(&badge_window, status);
                    }
                }
            });
        });
    }
}

#[cfg(test)]
mod tests {
    use super::unread_tip;

    #[test]
    fn unread_tooltip_uses_russian_plural_forms() {
        assert_eq!(unread_tip(1), "project_alpha — 1 непрочитанное сообщение");
        assert_eq!(unread_tip(2), "project_alpha — 2 непрочитанных сообщения");
        assert_eq!(unread_tip(4), "project_alpha — 4 непрочитанных сообщения");
        assert_eq!(unread_tip(5), "project_alpha — 5 непрочитанных сообщений");
        assert_eq!(unread_tip(11), "project_alpha — 11 непрочитанных сообщений");
        assert_eq!(unread_tip(14), "project_alpha — 14 непрочитанных сообщений");
        assert_eq!(unread_tip(21), "project_alpha — 21 непрочитанное сообщение");
        assert_eq!(unread_tip(22), "project_alpha — 22 непрочитанных сообщения");
        assert_eq!(unread_tip(25), "project_alpha — 25 непрочитанных сообщений");
        assert_eq!(unread_tip(100), "project_alpha — 100 непрочитанных сообщений");
        assert_eq!(unread_tip(101), "project_alpha — 101 непрочитанное сообщение");
        assert_eq!(unread_tip(111), "project_alpha — 111 непрочитанных сообщений");
        assert_eq!(unread_tip(112), "project_alpha — 112 непрочитанных сообщений");
    }

    #[test]
    fn streamer_mode_masks_unread_total_and_tooltip() {
        use std::sync::atomic::Ordering;
        let prev_mode = super::STREAMER_MODE.load(Ordering::SeqCst);
        let prev_unread = crate::mem::UNREAD.load(Ordering::SeqCst);
        crate::mem::UNREAD.store(17, Ordering::SeqCst);
        super::STREAMER_MODE.store(false, Ordering::SeqCst);
        assert_eq!(super::unread_total(), 17);
        assert!(super::tooltip(17).contains("17"));

        super::STREAMER_MODE.store(true, Ordering::SeqCst);
        assert_eq!(super::unread_total(), 0);
        assert_eq!(super::tooltip(17), "project_alpha");

        super::STREAMER_MODE.store(prev_mode, Ordering::SeqCst);
        crate::mem::UNREAD.store(prev_unread, Ordering::SeqCst);
    }

    #[cfg(windows)]
    #[test]
    fn legacy_appearance_json_without_tint_or_gradient_deserializes_cleanly() {
        let legacy = br##"{"accent":"#5ea5e8","light":true,"icon":"gear"}"##;
        let parsed: super::AppearanceFile = serde_json::from_slice(legacy).unwrap();
        assert_eq!(parsed.tint, None);
        assert_eq!(parsed.gradient, None);
        let appearance = crate::tray_badge::Appearance::parse(&parsed.accent, parsed.light, &parsed.icon)
            .unwrap()
            .with_tint(parsed.tint.as_deref(), parsed.gradient.as_ref())
            .unwrap();
        assert!(appearance.light);
        assert_eq!(appearance.icon, crate::tray_badge::IconStyle::Alpha);
        assert_eq!(appearance.tint, crate::tray_badge::IconTint::Adaptive);
        assert_eq!(appearance.gradient_hex(), None);
    }

    #[cfg(windows)]
    #[test]
    fn default_appearance_still_persists_when_no_file_was_restored() {
        let default = crate::tray_badge::Appearance::default();
        assert!(super::needs_appearance_persist(None, default));
        assert!(!super::needs_appearance_persist(Some(default), default));
        let other = crate::tray_badge::Appearance::parse("#7ba7f0", true, "hellas").unwrap();
        assert!(super::needs_appearance_persist(Some(default), other));
    }

    #[cfg(windows)]
    #[test]
    fn appearance_reports_failure_when_both_overlay_attempts_or_window_icon_fail() {
        assert!(!super::should_report_appearance_applied(true, true, true, false, Some(false)));
        assert!(!super::should_report_appearance_applied(true, true, true, false, None));
        assert!(super::should_report_appearance_applied(true, true, true, false, Some(true)));
        assert!(!super::should_report_appearance_applied(true, true, false, true, None));
        assert!(super::should_report_appearance_applied(true, true, true, true, None));
        assert!(super::should_report_appearance_applied(false, false, true, true, None));
    }
}

/// Brings the main window to the front, recreating it (and its WebView) from
/// the config if it was closed. `from_config` keeps `additionalBrowserArgs`,
/// and the builder-level window-event hook applies to the new window as well.
pub fn show_main<R: Runtime>(app: &AppHandle<R>) {
    let handle = app.clone();
    if let Err(error) = app.run_on_main_thread(move || show_main_on_ui_thread(&handle)) {
        tracing::warn!(%error, "could not dispatch show_main to UI thread");
    }
}

fn show_main_on_ui_thread<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(MAIN) {
        show_window(&window);
        return;
    }
    let Some(config) = app.config().app.windows.first() else {
        return;
    };
    // The config window starts with `create: false` and `visible: false`, so build and show it.
    let mut builder = match tauri::WebviewWindowBuilder::from_config(app, config) {
        Ok(b) => b,
        Err(error) => {
            tracing::warn!(%error, "could not prepare main window builder from config");
            return;
        }
    };
    if let Some(default_icon) = app.default_window_icon().cloned() {
        builder = builder.icon(default_icon).unwrap_or_else(|error| {
            tracing::warn!(%error, "could not attach default window icon to main window");
            tauri::WebviewWindowBuilder::from_config(app, config).expect("config already validated")
        });
    }
    match builder.build() {
        Ok(window) => {
            crate::webview::attach_permission_guard(&window);
            #[cfg(windows)]
            if let (Ok(hwnd), Ok(exe)) = (window.hwnd(), std::env::current_exe()) {
                if let Err(error) = crate::windows_shell::assign(
                    hwnd,
                    &app.config().identifier,
                    &app.package_info().name,
                    &exe,
                    tauri::utils::platform::WINDOWS_APP_ICON_RESOURCE_ID,
                ) {
                    tracing::debug!(%error, "could not set Windows taskbar relaunch properties");
                }
                if let Some(tg) = app.try_state::<crate::tg::Telegram>() {
                    let mode = tg.settings.get().capture_protection;
                    if mode > 0 {
                        let _ = crate::windows_shell::set_capture_protection(hwnd, mode);
                    }
                }
            }
            show_window(&window);
        }
        Err(error) => {
            tracing::warn!(%error, "could not recreate main window");
        }
    }
}
