//! Session-only geometry for the main window. Closing still frees its WebView.
use parking_lot::Mutex;
use windows_sys::Win32::{
    Foundation::RECT,
    UI::WindowsAndMessaging::{
        GetWindowPlacement, GetWindowRect, SetWindowPos, SWP_NOACTIVATE, SWP_NOZORDER,
        SW_SHOWMAXIMIZED, SW_SHOWMINIMIZED, WINDOWPLACEMENT, WPF_RESTORETOMAXIMIZED,
    },
};

static LAST: Mutex<Option<Saved>> = Mutex::new(None);

#[derive(Clone, Copy, Debug, PartialEq)]
struct Bounds {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

fn work_area(m: &tauri::Monitor) -> Bounds {
    let area = m.work_area();
    Bounds {
        x: area.position.x,
        y: area.position.y,
        width: area.size.width as i32,
        height: area.size.height as i32,
    }
}

struct Saved {
    monitor: Option<String>,
    scale: f64,
    // Outer frame in physical pixels relative to the monitor's work area.
    frame: Bounds,
    maximized: bool,
}

fn restore_maximized(show: u32, flags: u32) -> bool {
    show == SW_SHOWMAXIMIZED as u32
        || (show == SW_SHOWMINIMIZED as u32 && flags & WPF_RESTORETOMAXIMIZED != 0)
}

fn relative_frame(rect: RECT, origin: (i32, i32)) -> Option<Bounds> {
    let width = rect.right.checked_sub(rect.left)?;
    let height = rect.bottom.checked_sub(rect.top)?;
    (width > 0 && height > 0).then_some(Bounds {
        x: rect.left.checked_sub(origin.0)?,
        y: rect.top.checked_sub(origin.1)?,
        width,
        height,
    })
}

fn fit(frame: Bounds, scale_ratio: f64, area: Bounds) -> Option<Bounds> {
    if area.width <= 0 || area.height <= 0 || !scale_ratio.is_finite() || scale_ratio <= 0.0 {
        return None;
    }
    let scaled = |n: i32| (f64::from(n) * scale_ratio).round() as i32;
    let width = scaled(frame.width).clamp(1, area.width);
    let height = scaled(frame.height).clamp(1, area.height);
    Some(Bounds {
        x: area
            .x
            .checked_add(scaled(frame.x).clamp(0, area.width - width))?,
        y: area
            .y
            .checked_add(scaled(frame.y).clamp(0, area.height - height))?,
        width,
        height,
    })
}

pub fn remember<R: tauri::Runtime>(
    window: &tauri::Window<R>,
    hwnd: windows::Win32::Foundation::HWND,
) {
    let Ok(Some(monitor)) = window.current_monitor() else {
        return;
    };
    let mut placement = WINDOWPLACEMENT {
        length: std::mem::size_of::<WINDOWPLACEMENT>() as u32,
        ..Default::default()
    };
    // SAFETY: CloseRequested runs before destruction. Both calls only fill stack data.
    if unsafe { GetWindowPlacement(hwnd.0, &mut placement) } == 0 {
        return;
    }
    let maximized = restore_maximized(placement.showCmd, placement.flags);
    let mut rect = RECT::default();
    let frame = if !maximized
        && placement.showCmd != SW_SHOWMINIMIZED as u32
        && unsafe { GetWindowRect(hwnd.0, &mut rect) } != 0
    {
        // Capture the actual screen rectangle, including Windows Snap layouts.
        let area = work_area(&monitor);
        relative_frame(rect, (area.x, area.y))
    } else {
        // rcNormalPosition is already in workspace coordinates for a normal
        // top-level window. Subtracting a left/top taskbar again causes drift.
        let origin = monitor.position();
        relative_frame(placement.rcNormalPosition, (origin.x, origin.y))
    };
    if let Some(frame) = frame {
        *LAST.lock() = Some(Saved {
            monitor: monitor.name().cloned(),
            scale: monitor.scale_factor(),
            frame,
            maximized,
        });
    }
}

/// Called on the UI thread for a newly built, still hidden main window only.
pub fn restore<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    // No lock across native calls: SetWindowPos can synchronously dispatch events.
    let saved = LAST.lock().take();
    let Some(saved) = saved else { return };
    let target = saved
        .monitor
        .and_then(|name| {
            window
                .available_monitors()
                .ok()?
                .into_iter()
                .find(|m| m.name() == Some(&name))
        })
        .or_else(|| window.primary_monitor().ok().flatten());
    if let (Some(monitor), Ok(hwnd)) = (target, window.hwnd()) {
        let ratio = monitor.scale_factor() / saved.scale;
        if let Some(frame) = fit(saved.frame, ratio, work_area(&monitor)) {
            let apply = || {
                // SAFETY: HWND belongs to the new window on this thread. NOZORDER
                // ignores the null insert-after handle. Never show or activate here.
                unsafe {
                    SetWindowPos(
                        hwnd.0,
                        std::ptr::null_mut(),
                        frame.x,
                        frame.y,
                        frame.width,
                        frame.height,
                        SWP_NOZORDER | SWP_NOACTIVATE,
                    )
                }
            };
            // Crossing monitors can synchronously trigger TAO's WM_DPICHANGED
            // adjustment based on the newly created window's default size.
            let crosses_dpi = window
                .scale_factor()
                .is_ok_and(|s| s != monitor.scale_factor());
            if apply() != 0 && crosses_dpi {
                apply();
            }
        }
    }
    if saved.maximized {
        let _ = window.maximize();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bounds(x: i32, y: i32, width: i32, height: i32) -> Bounds {
        Bounds {
            x,
            y,
            width,
            height,
        }
    }

    #[test]
    fn negative_monitor_and_top_taskbar_do_not_shift_on_reopen() {
        let area = bounds(-1920, 40, 1920, 1040);
        let rect = RECT {
            left: -1800,
            top: 85,
            right: -560,
            bottom: 895,
        };
        let frame = relative_frame(rect, (area.x, area.y)).unwrap();
        let placement = RECT {
            top: 45,
            bottom: 855,
            ..rect
        };
        assert_eq!(relative_frame(placement, (-1920, 0)), Some(frame));
        assert_eq!(fit(frame, 1.0, area), Some(bounds(-1800, 85, 1240, 810)));
    }

    #[test]
    fn scales_offsets_and_size_but_not_virtual_desktop_origin() {
        let target = bounds(1920, -300, 2560, 1400);
        assert_eq!(
            fit(bounds(100, 50, 900, 600), 1.5, target),
            Some(bounds(2070, -225, 1350, 900))
        );
    }

    #[test]
    fn smaller_replacement_display_keeps_titlebar_accessible() {
        let area = bounds(40, 0, 1240, 720);
        assert_eq!(fit(bounds(1800, -400, 1600, 1300), 1.0, area), Some(area));
        assert_eq!(
            fit(bounds(1800, 800, 800, 600), 1.0, area),
            Some(bounds(480, 120, 800, 600))
        );
        assert_eq!(fit(area, f64::NAN, area), None);
        assert_eq!(fit(area, 1.0, bounds(0, 0, 0, 0)), None);
    }

    #[test]
    fn minimized_reopens_in_its_previous_state() {
        assert!(!restore_maximized(SW_SHOWMINIMIZED as u32, 0));
        assert!(restore_maximized(
            SW_SHOWMINIMIZED as u32,
            WPF_RESTORETOMAXIMIZED
        ));
        assert!(restore_maximized(SW_SHOWMAXIMIZED as u32, 0));
        assert!(!restore_maximized(1, WPF_RESTORETOMAXIMIZED));
    }
}
