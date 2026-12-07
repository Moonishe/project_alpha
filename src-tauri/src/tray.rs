//! Tray mode: closing the window destroys the WebView, the app lives on.
//!
//! The Telegram connection and the update task live in Rust state, so the
//! WebView (~65 MB of the footprint) is only needed while a window is on
//! screen. Closing the window drops it entirely; the tray icon brings a fresh
//! one back, and the frontend reloads its state from the backend.

use tauri::{
    AppHandle, Manager, Runtime,
    menu::{MenuBuilder, MenuItem},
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

/// Label of the main window, as given by the first entry in `tauri.conf.json`.
const MAIN: &str = "main";

#[cfg(windows)]
const APPEARANCE_FILE: &str = "desktop-appearance.json";

#[cfg(windows)]
static TRAY_ICON_DIRTY: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[cfg(windows)]
static TASKBAR_BADGE_DIRTY: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(true);

#[cfg(windows)]
struct DesktopStatus {
    tray: Mutex<TrayStatus>,
    appearance_write: Mutex<()>,
}

#[cfg(windows)]
#[derive(serde::Deserialize, serde::Serialize)]
struct AppearanceFile {
    accent: String,
    light: bool,
    icon: String,
}

#[cfg(windows)]
fn restore_appearance<R: Runtime>(app: &AppHandle<R>) -> Option<Appearance> {
    let path = app.path().app_config_dir().ok()?.join(APPEARANCE_FILE);
    let bytes = std::fs::read(path).ok()?;
    let saved: AppearanceFile = serde_json::from_slice(&bytes).ok()?;
    Appearance::parse(&saved.accent, saved.light, &saved.icon)
}

/// Creates the one and only tray icon. Called once from `setup`.
pub fn init<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let unread = unread_total();
    #[cfg(windows)]
    let status = {
        let mut status = TrayStatus::new(unread);
        status.appearance = restore_appearance(app).unwrap_or_default();
        app.manage(DesktopStatus {
            tray: Mutex::new(status),
            appearance_write: Mutex::new(()),
        });
        status
    };
    let open = MenuItem::with_id(app, "open", "Открыть kyus", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Выход", true, None::<&str>)?;
    let menu = MenuBuilder::new(app)
        .item(&open)
        .separator()
        .item(&quit)
        .build()?;

    let tray = TrayIconBuilder::with_id(MAIN)
        .tooltip(tooltip(unread))
        .menu(&menu)
        // Left click opens the window; the menu is for the right button only.
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => show_main(app),
            // A real exit: `Some` code is not stopped by `prevent_exit`.
            "quit" => app.exit(0),
            _ => {}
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
        });
    #[cfg(windows)]
    let tray = tray.icon(native_image(tray_badge::tray_pixels(
        status.unread,
        status.frame,
        status.appearance,
    )));
    #[cfg(not(windows))]
    let tray = if let Some(icon) = app.default_window_icon() {
        tray.icon(icon.clone())
    } else {
        tray
    };
    tray.build(app)?;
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
    format!("kyus — {n} {adj} {noun}")
}

fn unread_total() -> u32 {
    crate::mem::UNREAD.load(std::sync::atomic::Ordering::Relaxed)
}

fn tooltip(unread: u32) -> String {
    if unread == 0 {
        "kyus".to_owned()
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
                    || TASKBAR_BADGE_DIRTY.load(std::sync::atomic::Ordering::Relaxed)
            }) {
                set_tray_pixels(&handle, status);
                if let Some(window) = handle.get_webview_window(MAIN) {
                    apply_taskbar_badge(&window, status);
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
fn set_tray_pixels<R: Runtime>(app: &AppHandle<R>, status: TrayStatus) {
    let applied = app.tray_by_id(MAIN).is_some_and(|tray| {
        let image = native_image(tray_badge::tray_pixels(
            status.unread,
            status.frame,
            status.appearance,
        ));
        tray.set_icon(Some(image)).is_ok()
    });
    TRAY_ICON_DIRTY.store(!applied, std::sync::atomic::Ordering::Relaxed);
}

#[cfg(windows)]
fn apply_taskbar_badge<R: Runtime>(window: &tauri::WebviewWindow<R>, status: TrayStatus) {
    let applied = window
        .set_overlay_icon(
            tray_badge::overlay_pixels(status.unread, status.appearance).map(native_image),
        )
        .is_ok();
    TASKBAR_BADGE_DIRTY.store(!applied, std::sync::atomic::Ordering::Relaxed);
}

#[cfg(windows)]
fn set_window_pixels<R: Runtime>(window: &tauri::WebviewWindow<R>, status: TrayStatus) {
    let _ = window.set_icon(native_image(tray_badge::window_pixels(status.appearance)));
}

/// Saves the applied CSS accent and icon shape for the next tray-only start.
/// The command invokes this off the UI thread because config writes are durable.
#[cfg(windows)]
pub fn set_appearance<R: Runtime>(
    app: &AppHandle<R>,
    accent: &str,
    light: bool,
    icon: &str,
) -> Result<(), crate::error::UiError> {
    use crate::error::UiError;

    let appearance = Appearance::parse(accent, light, icon)
        .ok_or_else(|| UiError::new("BAD_REQUEST", "invalid desktop appearance"))?;
    let path = app
        .path()
        .app_config_dir()
        .map_err(|error| UiError::internal(error.to_string()))?
        .join(APPEARANCE_FILE);
    let saved = AppearanceFile {
        accent: appearance.hex(),
        light: appearance.light,
        icon: appearance.icon.name().to_owned(),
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
    if change_status(app, |status| status.appearance != appearance).is_none() {
        return Ok(());
    }
    crate::config::write_private_json(&path, &bytes)
        .map_err(|error| UiError::internal(error.to_string()))?;
    change_status(app, |status| {
        status.appearance = appearance;
        true
    });
    drop(write);

    let handle = app.clone();
    app.run_on_main_thread(move || {
        if let Some(status) = change_status(&handle, |_| true) {
            set_tray_pixels(&handle, status);
            if let Some(window) = handle.get_webview_window(MAIN) {
                set_window_pixels(&window, status);
                apply_taskbar_badge(&window, status);
            }
        }
    })
    .map_err(|error| UiError::internal(error.to_string()))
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
            for delay in [130, 180] {
                tokio::time::sleep(Duration::from_millis(delay)).await;
                let frame_handle = handle.clone();
                if handle
                    .run_on_main_thread(move || {
                        if let Some(status) = change_status(&frame_handle, TrayStatus::advance_pulse)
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
    if unread_total() != 0 {
        // The taskbar button is registered asynchronously when a new window is shown.
        let window = window.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(250)).await;
            let badge_window = window.clone();
            let _ = window.run_on_main_thread(move || {
                if let Some(status) = change_status(badge_window.app_handle(), |_| true) {
                    apply_taskbar_badge(&badge_window, status);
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
        assert_eq!(unread_tip(1), "kyus — 1 непрочитанное сообщение");
        assert_eq!(unread_tip(2), "kyus — 2 непрочитанных сообщения");
        assert_eq!(unread_tip(4), "kyus — 4 непрочитанных сообщения");
        assert_eq!(unread_tip(5), "kyus — 5 непрочитанных сообщений");
        assert_eq!(unread_tip(11), "kyus — 11 непрочитанных сообщений");
        assert_eq!(unread_tip(14), "kyus — 14 непрочитанных сообщений");
        assert_eq!(unread_tip(21), "kyus — 21 непрочитанное сообщение");
        assert_eq!(unread_tip(22), "kyus — 22 непрочитанных сообщения");
        assert_eq!(unread_tip(25), "kyus — 25 непрочитанных сообщений");
        assert_eq!(unread_tip(100), "kyus — 100 непрочитанных сообщений");
        assert_eq!(unread_tip(101), "kyus — 101 непрочитанное сообщение");
        assert_eq!(unread_tip(111), "kyus — 111 непрочитанных сообщений");
        assert_eq!(unread_tip(112), "kyus — 112 непрочитанных сообщений");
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
    let builder = match tauri::WebviewWindowBuilder::from_config(app, config) {
        Ok(b) => b,
        Err(error) => {
            tracing::warn!(%error, "could not prepare main window builder from config");
            return;
        }
    };
    match builder.build() {
        Ok(window) => {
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
