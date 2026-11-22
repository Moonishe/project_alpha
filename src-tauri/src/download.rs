//! Download pacing shared by every media path: split permit pools, bounded
//! waits and cooperative cancellation.
//!
//! grammers puts no timeout on `iter_download`/RPC: a connection that dies
//! mid-chunk (sleeping proxy, dropped Wi-Fi) would hold its semaphore permit
//! forever, and four such files used to freeze every thumbnail and avatar in
//! the app. Every network wait here is bounded, and a timeout surfaces as the
//! retryable `NETWORK` error so the permit is released by the normal `?` path.

use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tokio::sync::Notify;

use crate::error::UiError;

/// Metadata round-trips (get_messages_by_id, custom-emoji documents, peer
/// refreshes): small requests that must fail fast when the network is gone.
pub(crate) const METADATA_TIMEOUT: Duration = Duration::from_secs(15);
/// A whole thumbnail/avatar/emoji fetch, including its one reference-refresh
/// retry. Pictures are a few dozen KB; twenty seconds is generous.
pub(crate) const THUMB_TIMEOUT: Duration = Duration::from_secs(20);
/// One 512 KB download chunk. Bounding the CHUNK (not the whole file) keeps
/// multi-GB videos on slow lines alive while a dead connection still errors
/// out within a minute and returns its permit.
pub(crate) const FILE_CHUNK_TIMEOUT: Duration = Duration::from_secs(60);

/// The error a cancelled download returns. Distinct from `NETWORK` so the UI
/// can stay silent when the user closed the viewer themselves.
pub(crate) fn cancelled_error() -> UiError {
    UiError::new("CANCELLED", "the download was cancelled")
}

/// Cooperative cancellation for one in-flight download. Cheap to check
/// between chunks; `cancelled()` also wakes a task parked on a chunk request,
/// so closing the viewer does not wait out the chunk timeout.
pub(crate) struct CancelToken {
    flag: AtomicBool,
    notify: Notify,
}

impl CancelToken {
    pub(crate) fn new() -> Self {
        Self {
            flag: AtomicBool::new(false),
            notify: Notify::new(),
        }
    }

    pub(crate) fn cancel(&self) {
        self.flag.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }

    /// The between-chunks check: `token.check()?` aborts the download loop.
    pub(crate) fn check(&self) -> Result<(), UiError> {
        if self.is_cancelled() {
            Err(cancelled_error())
        } else {
            Ok(())
        }
    }

    /// Resolves once cancelled (immediately if it already happened). The
    /// waiter is registered BEFORE the flag is re-checked, so a `cancel()`
    /// racing this call cannot be missed: either the flag check sees it or
    /// `notify_waiters` wakes the registered future.
    pub(crate) async fn cancelled(&self) {
        let notified = self.notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if self.is_cancelled() {
            return;
        }
        notified.await;
    }
}

/// One in-flight operation shared by every caller that asked for the same key:
/// the leader publishes a single outcome and each waiter clones it. Errors
/// clone too, so a failed fetch errors EVERY waiter instead of leaving one
/// hanging on a sender that will never fire.
pub(crate) struct SharedFlight<V> {
    result: std::sync::Mutex<Option<Result<V, UiError>>>,
    notify: Notify,
}

impl<V: Clone> SharedFlight<V> {
    pub(crate) fn new() -> Self {
        Self {
            result: std::sync::Mutex::new(None),
            notify: Notify::new(),
        }
    }

    /// Publishes the outcome once. A late leader (or a drop guard) must not
    /// overwrite the first result a waiter may already have observed.
    pub(crate) fn complete(&self, result: Result<V, UiError>) {
        let mut slot = self
            .result
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if slot.is_none() {
            *slot = Some(result);
            drop(slot);
            self.notify.notify_waiters();
        }
    }

    /// The published outcome, if the leader already finished.
    pub(crate) fn result(&self) -> Option<Result<V, UiError>> {
        self.result
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Waits for the leader's outcome. The waiter is registered BEFORE the
    /// result is re-checked, so a `complete()` racing this call cannot be
    /// missed: either the check sees it or `notify_waiters` wakes the
    /// registered future.
    pub(crate) async fn wait(&self) -> Result<V, UiError> {
        loop {
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if let Some(result) = self.result() {
                return result;
            }
            notified.await;
        }
    }
}

/// `wait_cancelled(None)` never resolves: downloads without a viewer
/// (preserve, save) still get the timeout, just no explicit cancel.
pub(crate) async fn wait_cancelled(cancel: Option<&CancelToken>) {
    match cancel {
        Some(token) => token.cancelled().await,
        None => std::future::pending().await,
    }
}

/// Bounds a fallible network wait; an elapsed deadline becomes the retryable
/// `NETWORK` error (same shape as the login path's `with_login_timeout`).
pub(crate) async fn timed<F, T>(what: &str, limit: Duration, fut: F) -> Result<T, UiError>
where
    F: Future<Output = Result<T, UiError>>,
{
    match tokio::time::timeout(limit, fut).await {
        Ok(result) => result,
        Err(_) => Err(UiError::new(
            "NETWORK",
            format!("{what} timed out after {}s; check the network or proxy", limit.as_secs()),
        )),
    }
}

/// One download chunk under both guards: cancellation wins over a chunk that
/// arrives at the same moment, and a chunk that never arrives errors out as
/// `NETWORK` instead of holding the permit forever.
pub(crate) async fn guarded_chunk<F>(
    cancel: Option<&CancelToken>,
    limit: Duration,
    chunk: F,
) -> Result<Option<Vec<u8>>, UiError>
where
    F: Future<Output = Result<Option<Vec<u8>>, UiError>>,
{
    tokio::select! {
        biased;
        () = wait_cancelled(cancel) => Err(cancelled_error()),
        result = tokio::time::timeout(limit, chunk) => match result {
            Ok(inner) => inner,
            Err(_) => Err(UiError::new(
                "NETWORK",
                format!("a download chunk did not arrive within {}s; check the network or proxy", limit.as_secs()),
            )),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[tokio::test]
    async fn cancel_before_wait_resolves_immediately() {
        let token = CancelToken::new();
        token.cancel();
        tokio::time::timeout(Duration::from_millis(500), token.cancelled())
            .await
            .expect("an already-cancelled token must not park");
        assert!(token.is_cancelled());
        assert_eq!(token.check().unwrap_err().code, "CANCELLED");
    }

    #[tokio::test]
    async fn cancel_wakes_a_parked_waiter() {
        let token = Arc::new(CancelToken::new());
        let waiter = {
            let token = Arc::clone(&token);
            tokio::spawn(async move { token.cancelled().await })
        };
        // Let the waiter register before cancelling.
        tokio::time::sleep(Duration::from_millis(20)).await;
        token.cancel();
        tokio::time::timeout(Duration::from_millis(500), waiter)
            .await
            .expect("cancel must wake a parked waiter")
            .unwrap();
    }

    #[tokio::test]
    async fn uncancelled_check_passes() {
        let token = CancelToken::new();
        assert!(token.check().is_ok());
        assert!(!token.is_cancelled());
    }

    #[tokio::test]
    async fn guarded_chunk_times_out_as_network() {
        let err = guarded_chunk(
            None,
            Duration::from_millis(30),
            std::future::pending::<Result<Option<Vec<u8>>, UiError>>(),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "NETWORK");
    }

    #[tokio::test]
    async fn guarded_chunk_prefers_cancel_over_a_stalled_chunk() {
        let token = CancelToken::new();
        token.cancel();
        let err = guarded_chunk(
            Some(&token),
            Duration::from_secs(60),
            std::future::pending::<Result<Option<Vec<u8>>, UiError>>(),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "CANCELLED");
    }

    #[tokio::test]
    async fn guarded_chunk_passes_bytes_and_end_through() {
        let bytes = guarded_chunk(None, Duration::from_secs(1), async {
            Ok(Some(vec![1u8, 2, 3]))
        })
        .await
        .unwrap();
        assert_eq!(bytes, Some(vec![1u8, 2, 3]));
        let end = guarded_chunk(None, Duration::from_secs(1), async { Ok(None) })
            .await
            .unwrap();
        assert!(end.is_none());
        let err = guarded_chunk(None, Duration::from_secs(1), async {
            Err(UiError::new("MEDIA_EMPTY", "gone"))
        })
        .await
        .unwrap_err();
        assert_eq!(err.code, "MEDIA_EMPTY");
    }

    #[tokio::test]
    async fn timed_maps_an_elapsed_deadline_to_network() {
        let err = timed("test rpc", Duration::from_millis(20), async {
            tokio::time::sleep(Duration::from_secs(5)).await;
            Ok::<(), UiError>(())
        })
        .await
        .unwrap_err();
        assert_eq!(err.code, "NETWORK");
        let value = timed("test rpc", Duration::from_secs(1), async { Ok::<u32, UiError>(7) })
            .await
            .unwrap();
        assert_eq!(value, 7);
    }
}