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

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use tauri::{Emitter, Manager, Runtime, Window};

/// Whether the low target is currently set, so repeated resize events while
/// minimized cost nothing.
static LOW: AtomicBool = AtomicBool::new(false);
static BLUR_LOW: AtomicBool = AtomicBool::new(false);
static FOCUS_GENERATION: AtomicU64 = AtomicU64::new(0);
const BLUR_IDLE_TRIM_DELAY: Duration = Duration::from_secs(25);

fn should_apply_blur_trim(expected_gen: u64, current_gen: u64, minimized: bool) -> bool {
    expected_gen == current_gen && !minimized
}

fn advance_focus_generation() -> u64 {
    FOCUS_GENERATION
        .fetch_add(1, Ordering::SeqCst)
        .wrapping_add(1)
}

/// A destroyed window takes its WebView with it, and the next one starts at the
/// normal level, so the flag must not stay set.
pub fn on_destroyed<R: Runtime>(window: &Window<R>) {
    if window.label() != "main" {
        return;
    }
    advance_focus_generation();
    BLUR_LOW.store(false, Ordering::SeqCst);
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
    if LOW.swap(minimized, Ordering::SeqCst) == minimized {
        return;
    }
    advance_focus_generation();
    if BLUR_LOW.swap(false, Ordering::SeqCst) {
        let _ = window.emit("kyus:bg-idle", false);
    }
    let _ = window.emit("kyus:eco", minimized);
    if let Some(webview) = window.app_handle().get_webview_window(window.label()) {
        set_low_memory(&webview, minimized);
    }
    if minimized {
        // RAM wave 1: nobody is looking — release SQLite's clean cache pages on
        // every account database, then trim the host working set.
        shrink_sqlite_caches(window.app_handle());
    }
}

pub fn on_focused<R: Runtime>(window: &Window<R>, focused: bool) {
    if window.label() != "main" {
        return;
    }
    let generation = advance_focus_generation();
    if focused {
        if BLUR_LOW.swap(false, Ordering::SeqCst) {
            let _ = window.emit("kyus:bg-idle", false);
            if !LOW.load(Ordering::SeqCst) {
                if let Some(webview) = window.app_handle().get_webview_window(window.label()) {
                    set_low_memory(&webview, false);
                }
            }
        }
        return;
    }
    if LOW.load(Ordering::SeqCst) {
        return;
    }
    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(BLUR_IDLE_TRIM_DELAY).await;
        let main_app = app.clone();
        let _ = app.run_on_main_thread(move || {
            if !should_apply_blur_trim(
                generation,
                FOCUS_GENERATION.load(Ordering::SeqCst),
                LOW.load(Ordering::SeqCst),
            ) || BLUR_LOW.load(Ordering::SeqCst)
            {
                return;
            }
            if let Some(webview) = main_app.get_webview_window(&label) {
                BLUR_LOW.store(true, Ordering::SeqCst);
                let _ = webview.emit("kyus:bg-idle", true);
                set_low_memory(&webview, true);
                shrink_sqlite_caches(&main_app);
            }
        });
    });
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
fn set_low_memory<R: Runtime>(webview: &tauri::WebviewWindow<R>, low: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        ICoreWebView2_19,
    };
    use windows_core::Interface;

    let _ = webview.with_webview(move |platform| {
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
            let _ = core.SetMemoryUsageTargetLevel(level);
        }
    });
}

#[cfg(not(windows))]
fn set_low_memory<R: Runtime>(_webview: &tauri::WebviewWindow<R>, _low: bool) {}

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
