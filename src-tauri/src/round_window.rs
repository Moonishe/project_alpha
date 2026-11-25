//! Floating circular Picture-in-Picture window (`"round-pip"`) for round video notes.
//!
//! The `"round-pip"` window runs with minimal capabilities (no Telegram IPC,
//! no opener, no HTTP, no autostart) and communicates with `"main"` strictly
//! through `"round:session"` and `"round:command"` events.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{Emitter, LogicalPosition, LogicalSize, Manager, WebviewUrl, WebviewWindowBuilder};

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

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RoundWindowSession {
    pub peer_id: i64,
    pub message_id: i32,
    pub slot: Option<String>,
    pub src: String,
    pub title: String,
    pub playing: bool,
    pub muted: bool,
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
}

pub struct RoundWindowState {
    path: PathBuf,
    geometry: Mutex<RoundWindowGeometry>,
    latest_session: Mutex<Option<RoundWindowSession>>,
}

impl RoundWindowState {
    pub fn new(config_dir: PathBuf) -> Self {
        let path = config_dir.join(FILE_NAME);
        let geometry = load_geometry(&path);
        Self {
            path,
            geometry: Mutex::new(geometry),
            latest_session: Mutex::new(None),
        }
    }

    pub fn geometry(&self) -> RoundWindowGeometry {
        *self.lock_geometry()
    }

    pub fn set_geometry(&self, x: Option<i32>, y: Option<i32>, scale: u32) -> RoundWindowGeometry {
        let next = RoundWindowGeometry {
            x,
            y,
            scale: clamp_scale(scale),
        };
        let mut guard = self.lock_geometry();
        *guard = next;
        let _ = save_geometry(&self.path, &next);
        next
    }

    pub fn set_position(&self, x: i32, y: i32) -> RoundWindowGeometry {
        let next = self.update_position_in_memory(x, y);
        let _ = save_geometry(&self.path, &next);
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

    /// Persists the current in-memory geometry to disk.
    pub fn persist_geometry(&self) {
        let current = *self.lock_geometry();
        let _ = save_geometry(&self.path, &current);
    }

    pub fn set_latest_session(&self, session: Option<RoundWindowSession>) {
        *self
            .latest_session
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = session;
    }

    pub fn latest_session(&self) -> Option<RoundWindowSession> {
        self.latest_session
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    fn lock_geometry(&self) -> std::sync::MutexGuard<'_, RoundWindowGeometry> {
        self.geometry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

pub fn clamp_scale(scale: u32) -> u32 {
    scale.clamp(MIN_SCALE, MAX_SCALE)
}

pub fn window_diameter_for_scale(scale: u32) -> i32 {
    let clamped = clamp_scale(scale);
    (BASE_DIAMETER_PX * (clamped as f64) / 100.0).round() as i32
}

pub fn clamp_to_work_area(x: i32, y: i32, size: i32, area: MonitorWorkArea) -> (i32, i32) {
    let min_x = area.x;
    let min_y = area.y;
    let max_x = area.x + (area.width - size).max(0);
    let max_y = area.y + (area.height - size).max(0);
    (x.clamp(min_x, max_x), y.clamp(min_y, max_y))
}

/// Clamps a logical `(x, y)` coordinate against `monitor`'s work area (or the
/// resolved monitor for that coordinate when `monitor` is unavailable).
pub fn clamp_logical_position(
    app: &tauri::AppHandle,
    monitor: Option<tauri::Monitor>,
    logical_x: i32,
    logical_y: i32,
    scale: u32,
) -> (i32, i32) {
    let area = monitor
        .as_ref()
        .map(monitor_to_work_area)
        .unwrap_or_else(|| resolve_work_area(app, Some(logical_x), Some(logical_y)));
    let max_fit = area.width.min(area.height).max(120);
    let size = window_diameter_for_scale(scale).min(max_fit);
    clamp_to_work_area(logical_x, logical_y, size, area)
}

/// Opens `"round-pip"` or updates its size/position and shows it without
/// stealing keyboard focus from `"main"`.
pub fn open_or_update(app: &tauri::AppHandle, scale: u32) -> Result<(), UiError> {
    let clamped_scale = clamp_scale(scale);
    let saved = app
        .try_state::<RoundWindowState>()
        .map(|s| s.geometry())
        .unwrap_or_default();

    let area = resolve_work_area(app, saved.x, saved.y);
    let raw_size = window_diameter_for_scale(clamped_scale);
    let max_fit = area.width.min(area.height).max(120);
    let size = raw_size.min(max_fit);

    let (default_x, default_y) = (
        area.x + area.width - size - DEFAULT_MARGIN_PX,
        area.y + area.height - size - DEFAULT_MARGIN_PX,
    );
    let (target_x, target_y) = clamp_to_work_area(
        saved.x.unwrap_or(default_x),
        saved.y.unwrap_or(default_y),
        size,
        area,
    );

    if let Some(state) = app.try_state::<RoundWindowState>() {
        state.set_geometry(Some(target_x), Some(target_y), clamped_scale);
    }

    if let Some(win) = app.get_webview_window(ROUND_WINDOW_LABEL) {
        let _ = win.set_size(LogicalSize::new(size as f64, size as f64));
        let _ = win.set_position(LogicalPosition::new(target_x as f64, target_y as f64));
        if !win.is_visible().unwrap_or(false) {
            let _ = win.show();
        }
        return Ok(());
    }

    WebviewWindowBuilder::new(
        app,
        ROUND_WINDOW_LABEL,
        WebviewUrl::App("index.html?window=round-pip".into()),
    )
    .title("Oxigram Round Video")
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .focused(false)
    .shadow(false)
    .visible(true)
    .inner_size(size as f64, size as f64)
    .position(target_x as f64, target_y as f64)
    .build()
    .map_err(|e| UiError::new("ROUND_WINDOW_OPEN_FAILED", e.to_string()))?;

    Ok(())
}

/// Closes `"round-pip"` if open, persisting its clamped position first.
pub fn close(app: &tauri::AppHandle) -> Result<(), UiError> {
    let Some(win) = app.get_webview_window(ROUND_WINDOW_LABEL) else {
        return Ok(());
    };

    if let Some(state) = app.try_state::<RoundWindowState>() {
        if let (Ok(pos), Ok(sf)) = (win.outer_position(), win.scale_factor()) {
            let sf = if sf > 0.0 { sf } else { 1.0 };
            let logical_x = (pos.x as f64 / sf).round() as i32;
            let logical_y = (pos.y as f64 / sf).round() as i32;
            let monitor = win.current_monitor().ok().flatten();
            let (clamped_x, clamped_y) = clamp_logical_position(
                app,
                monitor,
                logical_x,
                logical_y,
                state.geometry().scale,
            );
            state.set_position(clamped_x, clamped_y);
        }
    }

    win.close()
        .map_err(|e| UiError::new("ROUND_WINDOW_CLOSE_FAILED", e.to_string()))
}

/// Relays playback session state from `"main"` to `"round-pip"`.
pub fn emit_session(app: &tauri::AppHandle, session: &RoundWindowSession) -> Result<(), UiError> {
    if let Some(state) = app.try_state::<RoundWindowState>() {
        state.set_latest_session(Some(session.clone()));
    }
    app.emit_to(ROUND_WINDOW_LABEL, EVENT_ROUND_SESSION, session)
        .map_err(|e| UiError::new("ROUND_WINDOW_EMIT_FAILED", e.to_string()))
}

/// Relays playback control commands from `"round-pip"` to `"main"`.
pub fn emit_command(app: &tauri::AppHandle, command: &RoundWindowCommand) -> Result<(), UiError> {
    app.emit_to("main", EVENT_ROUND_COMMAND, command)
        .map_err(|e| UiError::new("ROUND_WINDOW_EMIT_FAILED", e.to_string()))
}

fn monitor_to_work_area(monitor: &tauri::Monitor) -> MonitorWorkArea {
    let wa = monitor.work_area();
    let sf = monitor.scale_factor();
    let sf = if sf > 0.0 { sf } else { 1.0 };
    MonitorWorkArea {
        x: (wa.position.x as f64 / sf).round() as i32,
        y: (wa.position.y as f64 / sf).round() as i32,
        width: ((wa.size.width as f64 / sf).round() as i32).max(1),
        height: ((wa.size.height as f64 / sf).round() as i32).max(1),
    }
}

fn resolve_work_area(
    app: &tauri::AppHandle,
    saved_x: Option<i32>,
    saved_y: Option<i32>,
) -> MonitorWorkArea {
    if let (Some(x), Some(y)) = (saved_x, saved_y) {
        if let Ok(monitors) = app.available_monitors() {
            for monitor in monitors {
                let area = monitor_to_work_area(&monitor);
                if x >= area.x
                    && x < area.x + area.width
                    && y >= area.y
                    && y < area.y + area.height
                {
                    return area;
                }
            }
        }
    }

    if let Some(main) = app.get_webview_window("main") {
        if let Ok(Some(monitor)) = main.current_monitor() {
            return monitor_to_work_area(&monitor);
        }
    }

    if let Ok(Some(monitor)) = app.primary_monitor() {
        return monitor_to_work_area(&monitor);
    }

    if let Ok(monitors) = app.available_monitors() {
        if let Some(first) = monitors.first() {
            return monitor_to_work_area(first);
        }
    }

    MonitorWorkArea {
        x: 0,
        y: 0,
        width: 1280,
        height: 720,
    }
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

#[cfg(test)]
mod tests {
    use super::*;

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
        let dir = std::env::temp_dir().join(format!("oxigram-round-win-{}", std::process::id()));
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
        let dir = std::env::temp_dir().join(format!("oxigram-round-win-mem-{}", std::process::id()));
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
}
