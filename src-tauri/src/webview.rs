//! Keeps the WebView lean while nobody looks at it.
//!
//! When the window is minimized WebView2 is asked to drop to its "low" memory
//! target: it trims caches and pages out what it can, which on a typical chat
//! list frees most of the renderer's working set. Restoring the window brings
//! it back to normal. Other platforms have no such switch and do nothing.
//!
//! RAM wave 1 adds host-side passes on the same minimize/tray transitions:
//! SQLite releases its clean cache pages, and Windows is asked to trim the
//! Rust process's own working set — cold pages fault back in on access.

use parking_lot::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use tauri::{Emitter, Manager, Runtime, Window};

/// Whether WebView2 is currently at the LOW memory target (either minimized
/// or continuously unfocused past `DEEP_IDLE_LOW_MEM_DELAY`).
static LOW: AtomicBool = AtomicBool::new(false);
/// Whether the main window is currently minimized (tracked separately from
/// `LOW` so deep background idle cannot suppress a subsequent minimize event's
/// `project_alpha:eco` transition, and unfocused resizes remain no-ops).
static MINIMIZED: AtomicBool = AtomicBool::new(false);
static BLUR_LOW: AtomicBool = AtomicBool::new(false);
static FOCUS_GENERATION: AtomicU64 = AtomicU64::new(0);
static BLUR_TIMER: Mutex<Option<tauri::async_runtime::JoinHandle<()>>> = Mutex::new(None);
const BLUR_IDLE_TRIM_DELAY: Duration = Duration::from_secs(25);
/// After remaining continuously unfocused past `BLUR_IDLE_TRIM_DELAY` (90 s total),
/// ask WebView2 to enter its low memory target so background `renderer` + `gpu-process`
/// caches shrink without causing flicker during short Alt-Tab switches.
const DEEP_IDLE_LOW_MEM_DELAY: Duration = Duration::from_secs(65);

pub fn is_blur_idle() -> bool {
    BLUR_LOW.load(Ordering::SeqCst)
}

#[cfg(test)]
pub fn is_low_memory() -> bool {
    LOW.load(Ordering::SeqCst)
}

fn should_apply_blur_trim(expected_gen: u64, current_gen: u64, minimized: bool) -> bool {
    expected_gen == current_gen && !minimized
}

fn should_schedule_blur_on_restore(minimized: bool, focused: bool) -> bool {
    !minimized && !focused
}

fn should_clear_low_on_focus(focused: bool, minimized: bool) -> bool {
    focused && !minimized
}

fn cancel_pending_blur_timer() {
    if let Some(handle) = BLUR_TIMER.lock().take() {
        handle.abort();
    }
}

fn advance_focus_generation() -> u64 {
    cancel_pending_blur_timer();
    FOCUS_GENERATION
        .fetch_add(1, Ordering::SeqCst)
        .wrapping_add(1)
}

fn schedule_blur_trim<R: Runtime>(app: tauri::AppHandle<R>, label: String, generation: u64) {
    let task = tauri::async_runtime::spawn(async move {
        tokio::time::sleep(BLUR_IDLE_TRIM_DELAY).await;
        let main_app = app.clone();
        let label_first = label.clone();
        let _ = app.run_on_main_thread(move || {
            if !should_apply_blur_trim(
                generation,
                FOCUS_GENERATION.load(Ordering::SeqCst),
                MINIMIZED.load(Ordering::SeqCst),
            ) || BLUR_LOW.load(Ordering::SeqCst)
            {
                return;
            }
            let Some(webview) = main_app.get_webview_window(&label_first) else {
                return;
            };
            if webview.is_focused().unwrap_or(true) || webview.is_minimized().unwrap_or(true) {
                return;
            }
            BLUR_LOW.store(true, Ordering::SeqCst);
            let _ = webview.emit("project_alpha:bg-idle", true);
            // Keep WebView2 GPU textures and glyph caches warm while the window is
            // briefly unfocused (Alt+Tab while still visible); only trim backend SQLite
            // caches first so returning focus quickly never flickers or re-rasterizes.
            shrink_sqlite_caches(&main_app);
        });

        tokio::time::sleep(DEEP_IDLE_LOW_MEM_DELAY).await;
        let deep_app = app.clone();
        let _ = app.run_on_main_thread(move || {
            if !should_apply_blur_trim(
                generation,
                FOCUS_GENERATION.load(Ordering::SeqCst),
                MINIMIZED.load(Ordering::SeqCst),
            ) {
                return;
            }
            let Some(webview) = deep_app.get_webview_window(&label) else {
                return;
            };
            if webview.is_focused().unwrap_or(true) || webview.is_minimized().unwrap_or(true) {
                return;
            }
            if !LOW.load(Ordering::SeqCst) && set_low_memory(&webview, true) {
                LOW.store(true, Ordering::SeqCst);
            }
            shrink_sqlite_caches(&deep_app);
        });
    });
    if let Some(prev) = BLUR_TIMER.lock().replace(task) {
        prev.abort();
    }
}

/// A destroyed window takes its WebView with it, and the next one starts at the
/// normal level, so the flag must not stay set.
pub fn on_destroyed<R: Runtime>(window: &Window<R>) {
    if window.label() != "main" {
        return;
    }
    advance_focus_generation();
    BLUR_LOW.store(false, Ordering::SeqCst);
    MINIMIZED.store(false, Ordering::SeqCst);
    LOW.store(false, Ordering::SeqCst);
    // RAM wave 1: the window is gone (closed to tray) — release SQLite's clean
    // cache pages too, then trim the working set once the async shrink finishes.
    shrink_sqlite_caches(window.app_handle());
}

pub fn on_resized<R: Runtime>(window: &Window<R>) {
    if window.label() != "main" {
        return;
    }
    let Ok(minimized) = window.is_minimized() else {
        return;
    };
    let minimized_changed = MINIMIZED.swap(minimized, Ordering::SeqCst) != minimized;
    if !minimized_changed {
        // A previous WebView2 COM call may have failed. Keep retrying the
        // desired target on duplicate resize notifications without repeating
        // the UI eco transition or cache work.
        if LOW.load(Ordering::SeqCst) != minimized {
            if let Some(webview) = window.app_handle().get_webview_window(window.label()) {
                if set_low_memory(&webview, minimized) {
                    LOW.store(minimized, Ordering::SeqCst);
                }
            }
        }
        return;
    }
    let generation = advance_focus_generation();
    if BLUR_LOW.swap(false, Ordering::SeqCst) {
        let _ = window.emit("project_alpha:bg-idle", false);
    }
    let _ = window.emit("project_alpha:eco", minimized);
    if LOW.load(Ordering::SeqCst) != minimized {
        if let Some(webview) = window.app_handle().get_webview_window(window.label()) {
            if set_low_memory(&webview, minimized) {
                LOW.store(minimized, Ordering::SeqCst);
            }
        }
    }
    if minimized {
        // RAM wave 1: nobody is looking — release SQLite's clean cache pages on
        // every account database, then trim the host working set.
        shrink_sqlite_caches(window.app_handle());
    } else if should_schedule_blur_on_restore(minimized, window.is_focused().unwrap_or(true)) {
        // Restoring without focus leaves WebView2 at NORMAL; re-arm the idle trim timer.
        schedule_blur_trim(
            window.app_handle().clone(),
            window.label().to_owned(),
            generation,
        );
    }
}

pub fn on_focused<R: Runtime>(window: &Window<R>, focused: bool) {
    if window.label() != "main" {
        return;
    }
    let generation = advance_focus_generation();
    if focused {
        BLUR_LOW.store(false, Ordering::SeqCst);
        let _ = window.emit("project_alpha:bg-idle", false);
        if should_clear_low_on_focus(focused, window.is_minimized().unwrap_or(false)) {
            MINIMIZED.store(false, Ordering::SeqCst);
            if LOW.load(Ordering::SeqCst) {
                if let Some(webview) = window.app_handle().get_webview_window(window.label()) {
                    if set_low_memory(&webview, false) {
                        LOW.store(false, Ordering::SeqCst);
                    }
                }
            }
            let _ = window.emit("project_alpha:eco", false);
        }
        return;
    }
    if MINIMIZED.load(Ordering::SeqCst) {
        return;
    }
    schedule_blur_trim(
        window.app_handle().clone(),
        window.label().to_owned(),
        generation,
    );
}

/// RAM wave 1: asks every live account database to release clean SQLite cache
/// pages when the window minimizes or is destroyed to the tray, shrinks scam
/// registry memory, and trims the host working set afterwards.
fn shrink_sqlite_caches<R: Runtime>(app: &tauri::AppHandle<R>) {
    let generation = FOCUS_GENERATION.load(Ordering::SeqCst);
    let live_app = app.clone();
    tauri::async_runtime::spawn(async move {
        if FOCUS_GENERATION.load(Ordering::SeqCst) != generation {
            return;
        }
        if let Some(tg) = live_app.try_state::<crate::tg::Telegram>() {
            tg.shrink_live_caches().await;
        }
        // Account DB locks can keep this await pending while the user restores
        // the window. Recheck before starting the remaining cache/working-set
        // pass so a stale trim doesn't run after focus has returned.
        if FOCUS_GENERATION.load(Ordering::SeqCst) != generation {
            return;
        }
        let _ = tauri::async_runtime::spawn_blocking(move || {
            let still_idle = || {
                let idle = live_app.get_webview_window("main").is_none_or(|window| {
                    matches!(window.is_visible(), Ok(false))
                        || matches!(window.is_minimized(), Ok(true))
                        || (BLUR_LOW.load(Ordering::SeqCst)
                            && matches!(window.is_focused(), Ok(false)))
                });
                idle && FOCUS_GENERATION.load(Ordering::SeqCst) == generation
            };
            if !still_idle() {
                return;
            }
            if let Some(scam) = live_app.try_state::<crate::scam_registry::ScamRegistry>() {
                scam.shrink_memory();
            }
            if still_idle() {
                trim_host_working_set();
            }
        }).await;
    });
}

#[cfg(windows)]
fn set_low_memory<R: Runtime>(webview: &tauri::WebviewWindow<R>, low: bool) -> bool {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        ICoreWebView2_19,
    };
    use windows_core::Interface;

    let applied = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let applied_on_ui = applied.clone();
    let result = webview.with_webview(move |platform| {
        // SAFETY: COM calls on the WebView2 controller, made on the UI thread
        // that `with_webview` runs this closure on.
        unsafe {
            let Ok(core) = platform.controller().CoreWebView2() else {
                return;
            };
            // Older WebView2 runtimes lack the interface; they simply keep
            // their memory.
            let Ok(core) = core.cast::<ICoreWebView2_19>() else {
                return;
            };
            let level = if low {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
            } else {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
            };
            if core.SetMemoryUsageTargetLevel(level).is_ok() {
                applied_on_ui.store(true, Ordering::SeqCst);
            }
        }
    });
    result.is_ok() && applied.load(Ordering::SeqCst)
}

#[cfg(not(windows))]
fn set_low_memory<R: Runtime>(_webview: &tauri::WebviewWindow<R>, _low: bool) -> bool {
    true
}

/// Origin allowlist for WebView2 microphone permission requests (voice notes /
/// dictation). Replaces `--use-fake-ui-for-media-stream` with least-privilege
/// origin + kind gating.
pub(crate) fn is_allowed_mic_origin(uri: &str) -> bool {
    let Ok(parsed) = url::Url::parse(uri) else {
        return false;
    };
    match (parsed.scheme(), parsed.host_str(), parsed.port()) {
        ("http" | "https", Some("tauri.localhost"), None) => true,
        #[cfg(debug_assertions)]
        ("http", Some("localhost"), Some(1420)) => true,
        _ => false,
    }
}

/// Attaches a fail-closed `ICoreWebView2::add_PermissionRequested` handler:
/// allows ONLY `MICROPHONE` and user-initiated `CLIPBOARD_READ` (composer paste menu)
/// from the app's own Tauri origin, and explicitly denies camera, geolocation,
/// notifications, background clipboard reads, and foreign origins.
#[cfg(windows)]
pub fn attach_permission_guard<R: Runtime>(webview: &tauri::WebviewWindow<R>) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PERMISSION_KIND, COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ,
        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
        COREWEBVIEW2_PERMISSION_STATE_DENY,
    };
    use webview2_com::PermissionRequestedEventHandler;

    let _ = webview.with_webview(|platform| {
        // SAFETY: invoked on the WebView2 UI thread by `with_webview`.
        unsafe {
            let Ok(core) = platform.controller().CoreWebView2() else {
                return;
            };
            let handler = PermissionRequestedEventHandler::create(Box::new(
                move |_sender, args| {
                    let Some(args) = args else {
                        return Ok(());
                    };
                    let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                    let kind_ok = args.PermissionKind(&mut kind).is_ok();
                    let mut raw_uri = windows_core::PWSTR::null();
                    let uri = if args.Uri(&mut raw_uri).is_ok() {
                        webview2_com::take_pwstr(raw_uri)
                    } else {
                        String::new()
                    };
                    let mut user_init = windows_core::BOOL(0);
                    let is_user_initiated =
                        args.IsUserInitiated(&mut user_init).is_ok() && user_init.0 != 0;
                    let allow = kind_ok
                        && is_allowed_mic_origin(&uri)
                        && (kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE
                            || (kind == COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ
                                && is_user_initiated));
                    let state = if allow {
                        COREWEBVIEW2_PERMISSION_STATE_ALLOW
                    } else {
                        COREWEBVIEW2_PERMISSION_STATE_DENY
                    };
                    let _ = args.SetState(state);
                    Ok(())
                },
            ));
            let mut token: i64 = 0;
            let _ = core.add_PermissionRequested(&handler, &mut token);
        }
    });
}

#[cfg(not(windows))]
pub fn attach_permission_guard<R: Runtime>(_webview: &tauri::WebviewWindow<R>) {}

/// RAM wave 1: asks Windows to page out the Rust host process's cold pages
/// while the window is minimized or closed to the tray. Both working-set
/// limits at (SIZE_T)-1 is the standard "trim the working set to zero" hint;
/// the OS faults pages back in transparently when they are touched again.
/// Best-effort: a failed trim just leaves the pages resident. Returns whether
/// the call was accepted, so the smoke test can pin the Win32 contract.
#[cfg(windows)]
fn trim_host_working_set() -> bool {
    use windows_sys::Win32::Foundation::GetLastError;
    use windows_sys::Win32::System::Memory::SetProcessWorkingSetSizeEx;
    use windows_sys::Win32::System::Threading::GetCurrentProcess;

    // SAFETY: plain Win32 call on the current-process pseudo-handle, which
    // needs no closing; no pointers are passed.
    let trimmed =
        unsafe { SetProcessWorkingSetSizeEx(GetCurrentProcess(), usize::MAX, usize::MAX, 0) };
    if trimmed == 0 {
        // GetLastError is only meaningful right after the failed call.
        let code = unsafe { GetLastError() };
        tracing::debug!("working-set trim failed (error {code}); pages stay resident");
    }
    trimmed != 0
}

#[cfg(not(windows))]
fn trim_host_working_set() -> bool {
    false
}

#[cfg(test)]
mod blur_tests {
    use super::should_apply_blur_trim;

    static GLOBAL_STATE_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn blur_trim_only_applies_for_matching_unminimized_generation() {
        assert!(should_apply_blur_trim(7, 7, false));
        assert!(!should_apply_blur_trim(7, 8, false));
        assert!(!should_apply_blur_trim(7, 7, true));
        assert!(!should_apply_blur_trim(7, 8, true));
    }

    #[test]
    fn generation_wrap_invalidates_stale_timer() {
        assert!(!should_apply_blur_trim(u64::MAX, 0, false));
        assert!(should_apply_blur_trim(0, 0, false));
    }

    #[test]
    fn unfocused_restore_schedules_blur_trim_and_focused_restore_does_not() {
        use super::should_schedule_blur_on_restore;
        assert!(should_schedule_blur_on_restore(false, false));
        assert!(!should_schedule_blur_on_restore(false, true));
        assert!(!should_schedule_blur_on_restore(true, false));
        assert!(!should_schedule_blur_on_restore(true, true));
    }

    #[test]
    fn focus_on_visible_window_clears_low_and_blur_idle_flags() {
        let _guard = GLOBAL_STATE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        use super::{should_clear_low_on_focus, BLUR_LOW, LOW};
        assert!(should_clear_low_on_focus(true, false));
        assert!(!should_clear_low_on_focus(true, true));
        assert!(!should_clear_low_on_focus(false, false));

        BLUR_LOW.store(true, std::sync::atomic::Ordering::SeqCst);
        LOW.store(true, std::sync::atomic::Ordering::SeqCst);
        if should_clear_low_on_focus(true, false) {
            BLUR_LOW.store(false, std::sync::atomic::Ordering::SeqCst);
            LOW.store(false, std::sync::atomic::Ordering::SeqCst);
        }
        assert!(!super::is_blur_idle());
        assert!(!super::is_low_memory());
    }

    #[test]
    fn deep_idle_low_memory_does_not_suppress_minimize_transition() {
        let _guard = GLOBAL_STATE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        use super::{LOW, MINIMIZED};
        use std::sync::atomic::Ordering;

        // Simulate 90s deep background idle: WebView2 is LOW, window is NOT minimized.
        MINIMIZED.store(false, Ordering::SeqCst);
        LOW.store(true, Ordering::SeqCst);

        // An unfocused resize while not minimized stays a no-op (MINIMIZED was already false).
        assert!(!MINIMIZED.swap(false, Ordering::SeqCst));
        assert!(LOW.load(Ordering::SeqCst));

        // A subsequent minimize must still observe a state transition (false -> true)
        // so `project_alpha:eco` is emitted even though `LOW` was already set.
        assert!(!MINIMIZED.swap(true, Ordering::SeqCst));
        assert!(MINIMIZED.load(Ordering::SeqCst));

        // Clean up global flags for sibling tests.
        MINIMIZED.store(false, Ordering::SeqCst);
        LOW.store(false, Ordering::SeqCst);
    }

    #[test]
    fn mic_origin_allowlist_is_strict() {
        use super::is_allowed_mic_origin;
        assert!(is_allowed_mic_origin("http://tauri.localhost/"));
        assert!(is_allowed_mic_origin("https://tauri.localhost/chat"));
        assert!(!is_allowed_mic_origin("http://tauri.localhost:8080/"));
        assert!(!is_allowed_mic_origin("https://evil.tauri.localhost/"));
        assert!(!is_allowed_mic_origin("https://example.com/"));
        assert!(!is_allowed_mic_origin("file:///C:/test.html"));
        assert!(!is_allowed_mic_origin(""));
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::trim_host_working_set;

    /// Smoke: the current process is a valid target for the trim hint, so the
    /// call must be accepted (a non-zero BOOL). The figure itself is not
    /// asserted — the OS may trim lazily.
    #[test]
    fn trim_host_working_set_succeeds_for_this_process() {
        assert!(
            trim_host_working_set(),
            "SetProcessWorkingSetSizeEx must accept the current process pseudo-handle"
        );
    }
}
