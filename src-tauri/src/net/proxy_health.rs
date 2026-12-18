//! Foreground-only health checks for the route actually used by Telegram.
//! No timers or network polling run while the main window is inactive.

use std::sync::{
    Mutex,
    atomic::{AtomicU64, Ordering},
};
use std::time::Duration;

use serde::Serialize;
use tauri::Manager;
use tokio::sync::{Mutex as AsyncMutex, watch};
use tokio::time::Instant;

use super::proxy_store::{ProxyEntry, ProxyKind};
use crate::{error::UiError, settings::AppSettings, tg::Telegram};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum ProxyHealthStatus {
    Online,
    Offline,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProxyHealth {
    pub proxy_id: String,
    pub latency_ms: Option<i32>,
    pub status: ProxyHealthStatus,
    /// Unix seconds, matching ProxyEntry.last_checked_at.
    pub checked_at: i64,
}

#[derive(Clone)]
struct Completed {
    signature: String,
    health: ProxyHealth,
    finished: Instant,
    sequence: u64,
}

pub struct ProxyHealthMonitor {
    signal: watch::Sender<u64>,
    revision: AtomicU64,
    sequence: AtomicU64,
    latest: Mutex<Option<Completed>>,
    probe_lock: AsyncMutex<()>,
}

impl Default for ProxyHealthMonitor {
    fn default() -> Self {
        let (signal, _) = watch::channel(0);
        Self {
            signal,
            revision: AtomicU64::new(0),
            sequence: AtomicU64::new(0),
            latest: Mutex::new(None),
            probe_lock: AsyncMutex::new(()),
        }
    }
}

impl ProxyHealthMonitor {
    /// Profile edits, network recovery, manual tests and transport send errors
    /// restart the 60-second interval and invalidate a probe already in flight.
    pub fn reset(&self) {
        self.revision.fetch_add(1, Ordering::AcqRel);
        self.wake();
    }

    pub fn wake(&self) {
        self.signal
            .send_modify(|value| *value = value.wrapping_add(1));
    }

    fn completed(&self, signature: &str) -> Option<Completed> {
        self.latest
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .filter(|value| value.signature == signature)
            .cloned()
    }

    pub fn current(&self, tg: &Telegram) -> Option<ProxyHealth> {
        if !tg.settings.network_allowed() {
            return None;
        }
        let settings = tg.settings.snapshot();
        let (_, signature) = target(&settings)?;
        self.completed(&signature).map(|value| value.health)
    }

    pub async fn check_now(&self, app: &tauri::AppHandle) -> Result<ProxyHealth, UiError> {
        self.reset();
        self.probe(app).await.ok_or_else(|| {
            UiError::new(
                "PROXY_HEALTH_INACTIVE",
                "proxy health check requires an active main window and an enabled proxy",
            )
        })
    }

    async fn probe(&self, app: &tauri::AppHandle) -> Option<ProxyHealth> {
        // Manual and automatic checks never open two handshakes at once.
        let _lock = self.probe_lock.lock().await;
        let signal = self.signal.subscribe();
        let revision = self.revision.load(Ordering::Acquire);
        let (entry, signature, settings) = eligible_target(app)?;
        let future = super::ping::check_proxy(
            &entry,
            settings.doh_provider,
            &settings.custom_doh_url,
            settings.ip_strategy,
            &settings.tg_ws_proxy_dc_map,
        );
        let (latency_ms, checked_at) = guarded_probe(future, signal, || {
            revision == self.revision.load(Ordering::Acquire)
                && eligible_target(app).is_some_and(|(_, current, _)| current == signature)
        })
        .await?;
        // A synchronous settings write can race the wake notification. Compare
        // the full route signature again before publishing, never just its ID.
        if revision != self.revision.load(Ordering::Acquire)
            || !eligible_target(app).is_some_and(|(_, current, _)| current == signature)
        {
            return None;
        }
        let health = ProxyHealth {
            proxy_id: entry.id.clone(),
            latency_ms,
            status: if latency_ms.is_some() {
                ProxyHealthStatus::Online
            } else {
                ProxyHealthStatus::Offline
            },
            checked_at,
        };
        let sequence = self.sequence.fetch_add(1, Ordering::AcqRel).wrapping_add(1);
        *self.latest.lock().unwrap_or_else(|e| e.into_inner()) = Some(Completed {
            signature,
            health: health.clone(),
            finished: Instant::now(),
            sequence,
        });
        app.state::<Telegram>()
            .publish_proxy_health(health.clone())
            .await;
        self.wake();
        Some(health)
    }
}

/// Dropping a handshake future closes its socket. Window notifications that
/// leave the gate and profile unchanged do not restart an in-flight handshake.
async fn guarded_probe<T>(
    future: impl std::future::Future<Output = T>,
    mut signal: watch::Receiver<u64>,
    current: impl Fn() -> bool,
) -> Option<T> {
    if !current() {
        return None;
    }
    tokio::pin!(future);
    loop {
        tokio::select! {
            result = &mut future => return current().then_some(result),
            changed = signal.changed() => if changed.is_err() || !current() { return None; },
        }
    }
}

/// Select the effective main route, including the dedicated Telegram WS route.
/// VPN bypass deliberately produces no health traffic to the dormant proxy.
fn target(settings: &AppSettings) -> Option<(ProxyEntry, String)> {
    let (route, bypassed) = super::compute_route(settings, super::vpn::is_vpn_active());
    if bypassed || matches!(route, super::bridge::ActiveRoute::Direct { .. }) {
        return None;
    }
    let entry = if settings.tg_ws_proxy_enabled {
        ProxyEntry {
            id: "tg-ws-proxy".into(),
            kind: ProxyKind::TgWsProxy,
            ..ProxyEntry::default()
        }
    } else if settings.proxy_enabled {
        settings
            .proxies
            .iter()
            .find(|entry| entry.enabled && Some(&entry.id) == settings.active_proxy_id.as_ref())?
            .clone()
    } else {
        // Legacy SOCKS configuration is still an enabled effective proxy route.
        let mut entry = super::proxy_store::parse_single_proxy_link(settings.proxy_url.trim())?;
        entry.id = "legacy-proxy".into();
        entry
    };
    Some((entry, super::route_signature(&route, bypassed, settings)))
}

fn main_window_active(app: &tauri::AppHandle) -> bool {
    app.get_webview_window("main").is_some_and(|window| {
        window.is_visible().unwrap_or(false)
            && !window.is_minimized().unwrap_or(true)
            && window.is_focused().unwrap_or(false)
    })
}

fn eligible_target(
    app: &tauri::AppHandle,
) -> Option<(ProxyEntry, String, std::sync::Arc<AppSettings>)> {
    if !main_window_active(app) {
        return None;
    }
    let tg = app.try_state::<Telegram>()?;
    if !tg.settings.network_allowed() {
        return None;
    }
    let settings = tg.settings.snapshot();
    let (entry, signature) = target(&settings)?;
    Some((entry, signature, settings))
}

/// Both repeated successes and repeated failures use the same bounded backoff.
#[derive(Default)]
struct Schedule {
    previous: Option<ProxyHealthStatus>,
    step: usize,
}
impl Schedule {
    fn record(&mut self, status: ProxyHealthStatus) -> Duration {
        const SECONDS: [u64; 5] = [60, 120, 240, 480, 900];
        self.step = if self.previous == Some(status) {
            (self.step + 1).min(SECONDS.len() - 1)
        } else {
            0
        };
        self.previous = Some(status);
        Duration::from_secs(SECONDS[self.step])
    }
}

pub fn wake(app: &tauri::AppHandle) {
    if let Some(tg) = app.try_state::<Telegram>() {
        tg.net.proxy_health.wake();
    }
}

pub fn spawn(app: tauri::AppHandle) {
    crate::tg::spawn_logged("proxy-health", async move {
        let tg = app.state::<Telegram>();
        let monitor = &tg.net.proxy_health;
        let mut signal = monitor.signal.subscribe();
        let mut schedule = Schedule::default();
        let mut signature = String::new();
        let mut seen_sequence = 0;
        let mut revision = monitor.revision.load(Ordering::Acquire);
        let mut deadline = Instant::now();
        loop {
            // Pure event wait in the tray, on direct routes and on corrupt
            // settings: no periodic wakeups, DNS requests or TCP connections.
            let Some((_, current, _)) = eligible_target(&app) else {
                if signal.changed().await.is_err() {
                    return;
                }
                continue;
            };
            let next_revision = monitor.revision.load(Ordering::Acquire);
            if current != signature {
                signature = current;
                schedule = Schedule::default();
                seen_sequence = 0;
                deadline = Instant::now();
            } else if next_revision != revision {
                schedule = Schedule::default();
                deadline = Instant::now() + Duration::from_secs(60);
            }
            revision = next_revision;
            if let Some(completed) = monitor.completed(&signature) {
                if completed.sequence != seen_sequence {
                    seen_sequence = completed.sequence;
                    deadline = completed.finished + schedule.record(completed.health.status);
                }
            }
            tokio::select! {
                changed = signal.changed() => { if changed.is_err() { return; } },
                _ = tokio::time::sleep_until(deadline) => { monitor.probe(&app).await; }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn healthy_and_failed_routes_back_off_without_unbounded_polling() {
        for status in [ProxyHealthStatus::Online, ProxyHealthStatus::Offline] {
            let mut schedule = Schedule::default();
            let actual: Vec<u64> = (0..8).map(|_| schedule.record(status).as_secs()).collect();
            assert_eq!(actual, [60, 120, 240, 480, 900, 900, 900, 900]);
        }
    }

    #[test]
    fn status_transition_and_explicit_reset_restore_sixty_seconds() {
        let mut schedule = Schedule::default();
        for _ in 0..6 {
            schedule.record(ProxyHealthStatus::Offline);
        }
        assert_eq!(schedule.record(ProxyHealthStatus::Online).as_secs(), 60);
        assert_eq!(schedule.record(ProxyHealthStatus::Online).as_secs(), 120);
        schedule = Schedule::default();
        assert_eq!(schedule.record(ProxyHealthStatus::Online).as_secs(), 60);
    }

    #[tokio::test]
    async fn reset_invalidates_in_flight_generation_and_wakes_a_parked_monitor() {
        let monitor = ProxyHealthMonitor::default();
        let mut signal = monitor.signal.subscribe();
        monitor.reset();
        signal.changed().await.unwrap();
        assert_eq!(monitor.revision.load(Ordering::Acquire), 1);
        monitor.wake();
        signal.changed().await.unwrap();
        assert_eq!(
            monitor.revision.load(Ordering::Acquire),
            1,
            "window wake must not reset stable backoff"
        );
    }

    #[tokio::test]
    async fn in_flight_probe_is_dropped_on_profile_or_privacy_gate_change() {
        use std::sync::atomic::AtomicBool;
        for gate_change in [false, true] {
            let monitor = ProxyHealthMonitor::default();
            let allowed = AtomicBool::new(true);
            let future = guarded_probe(
                std::future::pending::<()>(),
                monitor.signal.subscribe(),
                || allowed.load(Ordering::Acquire) && monitor.revision.load(Ordering::Acquire) == 0,
            );
            let (result, _) = tokio::join!(future, async {
                if gate_change {
                    allowed.store(false, Ordering::Release);
                    monitor.wake();
                } else {
                    monitor.reset();
                }
            });
            assert!(result.is_none());
        }
    }

    #[tokio::test]
    async fn harmless_window_wake_preserves_the_single_handshake() {
        let monitor = ProxyHealthMonitor::default();
        let (send, receive) = tokio::sync::oneshot::channel();
        let future = guarded_probe(receive, monitor.signal.subscribe(), || true);
        let (result, _) = tokio::join!(future, async {
            monitor.wake();
            tokio::task::yield_now().await;
            send.send(42).unwrap();
        });
        assert_eq!(result.unwrap().unwrap(), 42);
    }

    #[tokio::test]
    async fn socks_health_requires_a_socks_handshake_not_only_tcp_accept() {
        use tokio::{
            io::{AsyncReadExt, AsyncWriteExt},
            net::TcpListener,
        };
        for accept_handshake in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let entry = ProxyEntry {
                host: "127.0.0.1".into(),
                port: listener.local_addr().unwrap().port(),
                ..ProxyEntry::default()
            };
            let server = tokio::spawn(async move {
                let (mut stream, _) = listener.accept().await.unwrap();
                if !accept_handshake {
                    return;
                }
                let mut greeting = [0; 2];
                stream.read_exact(&mut greeting).await.unwrap();
                assert_eq!(greeting[0], 5);
                let mut methods = vec![0; greeting[1] as usize];
                stream.read_exact(&mut methods).await.unwrap();
                stream.write_all(&[5, 0]).await.unwrap();
                let mut header = [0; 4];
                stream.read_exact(&mut header).await.unwrap();
                assert_eq!(&header[..3], &[5, 1, 0]);
                let tail = match header[3] {
                    1 => 6,
                    4 => 18,
                    3 => stream.read_u8().await.unwrap() as usize + 2,
                    _ => panic!("invalid SOCKS target"),
                };
                stream.read_exact(&mut vec![0; tail]).await.unwrap();
                stream
                    .write_all(&[5, 0, 0, 1, 127, 0, 0, 1, 0, 1])
                    .await
                    .unwrap();
            });
            let (latency, _) = super::super::ping::check_proxy(&entry, 0, "", 0, "").await;
            server.await.unwrap();
            assert_eq!(latency.is_some(), accept_handshake);
        }
    }

    #[test]
    fn only_enabled_effective_profiles_are_selected_and_edits_change_identity() {
        let mut settings = AppSettings::default();
        settings.tg_ws_proxy_enabled = false;
        settings.bypass_proxy_on_vpn = false;
        settings.proxy_url.clear();
        assert!(target(&settings).is_none());
        settings.proxy_enabled = true;
        let entry = ProxyEntry {
            id: "a".into(),
            host: "127.0.0.1".into(),
            port: 1080,
            ..ProxyEntry::default()
        };
        settings.proxies.push(entry);
        settings.active_proxy_id = Some("a".into());
        let (selected, before) = target(&settings).unwrap();
        assert_eq!(selected.id, "a");
        settings.proxies[0].password = "changed".into();
        assert_ne!(target(&settings).unwrap().1, before);
        settings.proxies[0].enabled = false;
        assert!(target(&settings).is_none());
    }

    #[test]
    fn cached_health_never_crosses_profile_signatures() {
        let monitor = ProxyHealthMonitor::default();
        *monitor.latest.lock().unwrap() = Some(Completed {
            signature: "old".into(),
            health: ProxyHealth {
                proxy_id: "a".into(),
                latency_ms: Some(5),
                status: ProxyHealthStatus::Online,
                checked_at: 1,
            },
            finished: Instant::now(),
            sequence: 1,
        });
        assert!(monitor.completed("new").is_none());
        assert_eq!(monitor.completed("old").unwrap().health.latency_ms, Some(5));
    }
}
