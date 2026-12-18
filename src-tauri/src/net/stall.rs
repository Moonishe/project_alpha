//! Early-stall detector for proxy / WS connections throttled on the first few hundred KiB.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use crate::net_log::NetLog;

pub const EARLY_WINDOW_BYTES: u64 = 512 * 1024;
pub const EARLY_STALL_TIMEOUT: Duration = Duration::from_secs(5);
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(120);

static STALL_EVENTS: AtomicU64 = AtomicU64::new(0);

pub fn stall_events_count() -> u64 {
    STALL_EVENTS.load(Ordering::Relaxed)
}

pub fn record_stall(transport: &str, target: &str, bytes_down: u64) {
    STALL_EVENTS.fetch_add(1, Ordering::Relaxed);
    NetLog::global().record(
        "stall",
        "EARLY-STALL",
        target,
        None,
        EARLY_STALL_TIMEOUT.as_millis() as u32,
        false,
        &format!("{transport} stalled after {bytes_down} B received"),
    );
}

#[derive(Debug, Clone)]
pub struct StallWatchdog {
    pub bytes_up: u64,
    pub bytes_down: u64,
    pub last_down_at: Instant,
    pub pending_since: Option<Instant>,
}

impl Default for StallWatchdog {
    fn default() -> Self {
        Self::new(Instant::now())
    }
}

impl StallWatchdog {
    pub fn new(now: Instant) -> Self {
        Self {
            bytes_up: 0,
            bytes_down: 0,
            last_down_at: now,
            pending_since: None,
        }
    }

    pub fn record_up(&mut self, n: usize, now: Instant) {
        let _ = self.record_up_armed(n, now);
    }

    /// Records upstream bytes and returns `true` if the stall timer just armed (`None -> Some`).
    pub fn record_up_armed(&mut self, n: usize, now: Instant) -> bool {
        if n == 0 {
            return false;
        }
        self.bytes_up = self.bytes_up.saturating_add(n as u64);
        if self.bytes_down < EARLY_WINDOW_BYTES && self.pending_since.is_none() {
            self.pending_since = Some(now);
            return true;
        }
        false
    }

    pub fn record_down(&mut self, n: usize, now: Instant) {
        let _ = self.record_down_cleared(n, now);
    }

    /// Records downstream bytes and returns `true` if a pending stall window was cleared.
    pub fn record_down_cleared(&mut self, n: usize, now: Instant) -> bool {
        if n == 0 {
            return false;
        }
        let was_pending = self.pending_since.is_some();
        self.bytes_down = self.bytes_down.saturating_add(n as u64);
        self.last_down_at = now;
        self.pending_since = None;
        was_pending
    }

    pub fn is_stalled(&self, now: Instant) -> bool {
        if self.bytes_down >= EARLY_WINDOW_BYTES || self.bytes_up == 0 {
            return false;
        }
        self.pending_since
            .is_some_and(|since| now.saturating_duration_since(since) >= EARLY_STALL_TIMEOUT)
    }
}

/// Event-driven early-stall monitor: sleeps without polling while idle, arms a single
/// `sleep_until(pending_since + EARLY_STALL_TIMEOUT)` when upstream bytes await a reply,
/// and disarms permanently once `bytes_down >= disarm_bytes`.
pub async fn wait_for_stall(
    watchdog: &parking_lot::Mutex<StallWatchdog>,
    notify: &tokio::sync::Notify,
    disarm_bytes: u64,
    transport: &str,
    target: &str,
) -> u64 {
    loop {
        let state = {
            let g = watchdog.lock();
            if g.bytes_down >= disarm_bytes {
                None
            } else {
                let now = Instant::now();
                Some((
                    g.is_stalled(now),
                    g.bytes_down,
                    g.pending_since
                        .map(|since| tokio::time::Instant::from_std(since + EARLY_STALL_TIMEOUT)),
                ))
            }
        };
        let Some((stalled, down_bytes, deadline)) = state else {
            std::future::pending::<()>().await;
            unreachable!();
        };
        if stalled {
            record_stall(transport, target, down_bytes);
            return down_bytes;
        }
        match deadline {
            Some(dl) => {
                tokio::select! {
                    _ = tokio::time::sleep_until(dl) => {}
                    _ = notify.notified() => {}
                }
            }
            None => {
                notify.notified().await;
            }
        }
    }
}

/// Relays two bidirectional streams while aborting early if downstream stalls on the first 512 KiB
/// after upstream traffic was sent.
pub async fn relay_with_stall_guard<A, B>(
    client: A,
    remote: B,
    transport: &str,
    target: &str,
) where
    A: AsyncRead + AsyncWrite + Unpin,
    B: AsyncRead + AsyncWrite + Unpin,
{
    let (mut cr, mut cw) = tokio::io::split(client);
    let (mut rr, mut rw) = tokio::io::split(remote);
    let watchdog = parking_lot::Mutex::new(StallWatchdog::new(Instant::now()));
    let stalled_flag = std::sync::atomic::AtomicBool::new(false);

    let progress = tokio::sync::Notify::new();
    let stall_notify = tokio::sync::Notify::new();

    async fn forward_chunk<W: tokio::io::AsyncWrite + Unpin>(
        writer: &mut W,
        mut chunk: &[u8],
        progress: &tokio::sync::Notify,
    ) -> std::io::Result<()> {
        progress.notify_one();
        while !chunk.is_empty() {
            let n = writer.write(chunk).await?;
            if n == 0 {
                return Err(std::io::ErrorKind::WriteZero.into());
            }
            progress.notify_one();
            chunk = &chunk[n..];
        }
        Ok(())
    }

    let up = async {
        let mut buf = vec![0u8; 32 * 1024];
        loop {
            let n = cr.read(&mut buf).await?;
            if n == 0 {
                return rw.shutdown().await;
            }
            if watchdog.lock().record_up_armed(n, Instant::now()) {
                stall_notify.notify_one();
            }
            forward_chunk(&mut rw, &buf[..n], &progress).await?;
        }
    };

    let down = async {
        let mut buf = vec![0u8; 32 * 1024];
        loop {
            let n = rr.read(&mut buf).await?;
            if n == 0 {
                return cw.shutdown().await;
            }
            if watchdog.lock().record_down_cleared(n, Instant::now()) {
                stall_notify.notify_one();
            }
            forward_chunk(&mut cw, &buf[..n], &progress).await?;
        }
    };

    let guard = async {
        wait_for_stall(&watchdog, &stall_notify, EARLY_WINDOW_BYTES, transport, target).await;
        stalled_flag.store(true, Ordering::Relaxed);
    };

    let idle = async {
        while tokio::time::timeout(IDLE_TIMEOUT, progress.notified())
            .await
            .is_ok()
        {}
    };

    tokio::select! {
        _ = async { tokio::try_join!(up, down) } => {},
        _ = idle => {},
        _ = guard => {},
    }
    let _ = stalled_flag.load(Ordering::Relaxed);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stall_watchdog_detects_early_freeze_only_in_first_512k_when_waiting_for_reply() {
        let t0 = Instant::now();
        let mut w = StallWatchdog::new(t0);

        // Idle without upstream request never counts as stalled.
        assert!(!w.is_stalled(t0 + Duration::from_secs(10)));

        w.record_up(128, t0);
        assert!(!w.is_stalled(t0 + Duration::from_secs(3)));
        assert!(w.is_stalled(t0 + Duration::from_secs(5)));

        // Receiving data clears pending stall.
        w.record_down(100 * 1024, t0 + Duration::from_secs(4));
        assert!(!w.is_stalled(t0 + Duration::from_secs(10)));

        // Sending again inside the first 512 KiB arms another 5s stall window.
        w.record_up(64, t0 + Duration::from_secs(11));
        assert!(!w.is_stalled(t0 + Duration::from_secs(14)));
        assert!(w.is_stalled(t0 + Duration::from_secs(16)));

        // Once >= 512 KiB is downloaded cleanly, early-stall detector disarms.
        w.record_down(450 * 1024, t0 + Duration::from_secs(17));
        w.record_up(64, t0 + Duration::from_secs(18));
        assert!(!w.is_stalled(t0 + Duration::from_secs(30)));
    }

    #[tokio::test]
    async fn relay_with_stall_guard_forwards_bidirectional_bytes_cleanly() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let (mut client_end, bridge_a) = tokio::io::duplex(1024);
        let (bridge_b, mut upstream_end) = tokio::io::duplex(1024);

        let relay = tokio::spawn(async move {
            relay_with_stall_guard(bridge_a, bridge_b, "test", "loopback").await
        });

        let upstream = tokio::spawn(async move {
            let mut buf = [0u8; 9];
            upstream_end.read_exact(&mut buf).await.unwrap();
            assert_eq!(&buf, b"ping-data");
            upstream_end.write_all(b"pong-reply").await.unwrap();
            upstream_end.shutdown().await.unwrap();
        });

        client_end.write_all(b"ping-data").await.unwrap();
        client_end.shutdown().await.unwrap();
        let mut reply = Vec::new();
        client_end.read_to_end(&mut reply).await.unwrap();
        assert_eq!(reply, b"pong-reply");

        upstream.await.unwrap();
        relay.await.unwrap();
    }

    #[tokio::test]
    async fn wait_for_stall_arms_and_disarms_via_notify() {
        let watchdog = parking_lot::Mutex::new(StallWatchdog::new(Instant::now()));
        let notify = tokio::sync::Notify::new();

        // While idle, wait_for_stall stays dormant without tripping.
        let idle_check = tokio::time::timeout(
            Duration::from_millis(40),
            wait_for_stall(&watchdog, &notify, EARLY_WINDOW_BYTES, "test", "idle"),
        )
        .await;
        assert!(idle_check.is_err());

        // Arm upstream write, then clear via downstream reply before timeout.
        assert!(watchdog.lock().record_up_armed(64, Instant::now()));
        notify.notify_one();
        assert!(watchdog.lock().record_down_cleared(128, Instant::now()));
        notify.notify_one();

        let cleared_check = tokio::time::timeout(
            Duration::from_millis(40),
            wait_for_stall(&watchdog, &notify, EARLY_WINDOW_BYTES, "test", "cleared"),
        )
        .await;
        assert!(cleared_check.is_err());

        // Back-dated pending_since trips immediately once notified.
        {
            let mut g = watchdog.lock();
            g.pending_since = Some(Instant::now() - EARLY_STALL_TIMEOUT - Duration::from_millis(10));
        }
        let tripped = tokio::time::timeout(
            Duration::from_millis(100),
            wait_for_stall(&watchdog, &notify, EARLY_WINDOW_BYTES, "test", "stalled"),
        )
        .await
        .expect("expired stall window should return immediately");
        assert_eq!(tripped, 128);
    }
}
