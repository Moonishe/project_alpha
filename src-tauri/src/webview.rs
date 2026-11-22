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

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{Manager, Runtime, Window};

/// Whether the low target is currently set, so repeated resize events while
/// minimized cost nothing.
static LOW: AtomicBool = AtomicBool::new(false);

/// A destroyed window takes its WebView with it, and the next one starts at the
/// normal level, so the flag must not stay set.
pub fn on_destroyed<R: Runtime>(window: &Window<R>) {
    LOW.store(false, Ordering::Relaxed);
    // RAM wave 1: the window is gone (closed to tray) — release SQLite's clean
    // cache pages too, not just the WebView's.
    shrink_sqlite_caches(window.app_handle());
    trim_host_working_set();
}

pub fn on_resized<R: Runtime>(window: &Window<R>) {
    let minimized = window.is_minimized().unwrap_or(false);
    if LOW.swap(minimized, Ordering::Relaxed) == minimized {
        return;
    }
    if let Some(webview) = window.app_handle().get_webview_window(window.label()) {
        set_low_memory(&webview, minimized);
    }
    if minimized {
        // RAM wave 1: nobody is looking — release SQLite's clean cache pages on
        // every account database, alongside the WebView's low-memory target.
        shrink_sqlite_caches(window.app_handle());
        trim_host_working_set();
    }
}

/// RAM wave 1: asks every account database to release clean SQLite cache pages
/// when the window minimizes or is destroyed to the tray. Two complementary
/// passes, both best-effort and off the UI thread:
/// - the disk-side maintenance pass (`Telegram::shrink_memory`) covers the lazy
///   slots on the blocking pool and takes no manager lock;
/// - the live pass (`Telegram::shrink_live_caches`) trims the connected
///   accounts' OWN page caches — shrink_memory is per-connection, so the
///   maintenance pass cannot reach them. Window events are synchronous while
///   the manager lock is a tokio mutex, so the live pass runs in a spawned
///   async task (which briefly clones the Db handles out of the lock, releases
///   it, and only then locks each database on the blocking pool).
fn shrink_sqlite_caches<R: Runtime>(app: &tauri::AppHandle<R>) {
    let disk_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(tg) = disk_app.try_state::<crate::tg::Telegram>() {
            tg.shrink_memory();
        }
    });
    let live_app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(tg) = live_app.try_state::<crate::tg::Telegram>() {
            tg.shrink_live_caches().await;
        }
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
