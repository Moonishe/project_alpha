//! Download pacing shared by every media path: split permit pools, bounded
//! waits and cooperative cancellation.
//!
//! grammers puts no timeout on `iter_download`/RPC: a connection that dies
//! mid-chunk (sleeping proxy, dropped Wi-Fi) would hold its semaphore permit
//! forever, and four such files used to freeze every thumbnail and avatar in
//! the app. Every network wait here is bounded, and a timeout surfaces as the
//! retryable `NETWORK` error so the permit is released by the normal `?` path.

use std::collections::HashSet;
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use grammers_client::{Client, InvocationError, media::Downloadable, tl};
use tokio::sync::Notify;

use crate::error::UiError;

pub(crate) const MAX_CHUNK_SIZE: i32 = 512 * 1024;
const FILE_MIGRATE_ERROR: i32 = 303;
const MAX_DOWNLOAD_RETRIES: usize = 8;

const DANGEROUS_AUTO_DOWNLOAD_EXTS: &[&str] = &[
    "exe", "msi", "msp", "msix", "msixbundle", "appx", "appxbundle", "application", "bat", "cmd",
    "com", "ps1", "psm1", "psd1", "vbs", "vbe", "vb", "vbscript", "js", "jse", "ws", "wsf", "wsh",
    "wsc", "sct", "hta", "cpl", "pif", "scr", "reg", "msc", "inf", "dll", "jar", "lnk", "url",
    "scf", "chm", "vhd", "vhdx", "appref-ms", "settingcontent-ms", "library-ms",
];

const ARCHIVE_AUTO_DOWNLOAD_EXTS: &[&str] = &[
    "zip", "7z", "rar", "tar", "gz", "tgz", "bz2", "xz", "zst", "lzma", "lz4", "iso", "img",
    "cab", "lha", "lzh", "apk",
];

const DANGEROUS_AUTO_DOWNLOAD_MIMES: &[&str] = &[
    "application/x-msdownload",
    "application/x-dosexec",
    "application/x-msdos-program",
    "application/vnd.microsoft.portable-executable",
    "application/x-msi",
    "application/x-ms-application",
    "application/msixbundle",
    "application/x-ms-shortcut",
    "application/x-executable",
    "application/x-sh",
    "application/x-shellscript",
    "text/x-shellscript",
    "application/x-bat",
    "application/x-csh",
    "application/x-powershell",
    "application/javascript",
    "text/javascript",
    "application/x-javascript",
    "application/java-archive",
    "application/hta",
    "application/x-ms-hta",
    "application/x-vbs",
    "text/vbscript",
];

const ARCHIVE_AUTO_DOWNLOAD_MIMES: &[&str] = &[
    "application/zip",
    "application/x-zip-compressed",
    "application/x-7z-compressed",
    "application/x-rar-compressed",
    "application/vnd.rar",
    "application/x-tar",
    "application/gzip",
    "application/x-gzip",
    "application/x-bzip2",
    "application/x-xz",
    "application/zstd",
    "application/x-iso9660-image",
    "application/vnd.ms-cab-compressed",
    "application/vnd.android.package-archive",
];

/// Returns `true` when an automatic/background download of `file_name` (or its
/// declared `mime_type`) should be blocked by the dangerous-file or archive guard.
pub(crate) fn is_auto_download_blocked_with_mime(
    file_name: &str,
    mime_type: Option<&str>,
    block_dangerous: bool,
    block_archives: bool,
) -> bool {
    if is_auto_download_blocked(file_name, block_dangerous, block_archives) {
        return true;
    }
    let Some(raw_mime) = mime_type else {
        return false;
    };
    let mime = raw_mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if mime.is_empty() {
        return false;
    }
    (block_dangerous && DANGEROUS_AUTO_DOWNLOAD_MIMES.contains(&mime.as_str()))
        || (block_archives && ARCHIVE_AUTO_DOWNLOAD_MIMES.contains(&mime.as_str()))
}

/// Returns `true` when an automatic/background download of `file_name` should be
/// blocked by the Windows dangerous-file or archive auto-download guard.
pub(crate) fn is_auto_download_blocked(
    file_name: &str,
    block_dangerous: bool,
    block_archives: bool,
) -> bool {
    let cleaned: String = file_name
        .chars()
        .filter(|&c| {
            !matches!(
                c,
                '\u{202A}'..='\u{202E}'
                    | '\u{2066}'..='\u{2069}'
                    | '\u{200B}'..='\u{200F}'
                    | '\u{FEFF}'
            ) && !c.is_control()
        })
        .collect();
    // Inspect every `:`-separated segment (NTFS Alternate Data Streams like
    // `file.txt:evil.exe` and Windows drive paths like `C:\temp\payload.exe`)
    // after extracting the basename past `/` or `\`, and trim Unicode
    // whitespace together with trailing dots (e.g. `evil.exe\u{00A0}.`).
    cleaned.split(':').any(|segment| {
        let base = segment.rsplit(['/', '\\']).next().unwrap_or(segment);
        let trimmed = base
            .trim_start()
            .trim_end_matches(|c: char| c == '.' || c.is_whitespace());
        let Some((_, ext)) = trimmed.rsplit_once('.') else {
            return false;
        };
        let ext = ext.to_ascii_lowercase();
        (block_dangerous && DANGEROUS_AUTO_DOWNLOAD_EXTS.contains(&ext.as_str()))
            || (block_archives && ARCHIVE_AUTO_DOWNLOAD_EXTS.contains(&ext.as_str()))
    })
}

/// Maps user speed-boost level (`0..=2`) to parallel transfer worker count.
pub(crate) fn boost_worker_count(boost: u8) -> usize {
    match boost {
        0 => 4,
        1 => 8,
        _ => 12,
    }
}

/// Shared DC migration and exported-authorization coordination across parallel
/// chunk workers of the same media transfer so only one worker exports/imports
/// DC auth and migrated DC discoveries apply immediately to sibling workers.
pub(crate) struct SharedDcState {
    dc: std::sync::atomic::AtomicI32,
    auth_copied: tokio::sync::Mutex<HashSet<i32>>,
}

impl SharedDcState {
    pub(crate) fn new(initial_dc: Option<i32>) -> Self {
        Self {
            dc: std::sync::atomic::AtomicI32::new(initial_dc.unwrap_or(0)),
            auth_copied: tokio::sync::Mutex::new(HashSet::new()),
        }
    }

    pub(crate) fn current_dc(&self) -> Option<i32> {
        let v = self.dc.load(Ordering::Relaxed);
        (v > 0).then_some(v)
    }

    pub(crate) fn set_dc(&self, dc: i32) {
        if dc > 0 {
            self.dc.store(dc, Ordering::Relaxed);
        }
    }

    pub(crate) async fn ensure_auth_in_dc(
        &self,
        client: &Client,
        target_dc: i32,
    ) -> Result<(), UiError> {
        let mut copied = self.auth_copied.lock().await;
        if copied.contains(&target_dc) {
            // A sibling worker already imported auth into `target_dc`.
            return Ok(());
        }
        let tl::enums::auth::ExportedAuthorization::Authorization(exported) = client
            .invoke(&tl::functions::auth::ExportAuthorization { dc_id: target_dc })
            .await?;
        client
            .invoke_in_dc(
                target_dc,
                &tl::functions::auth::ImportAuthorization {
                    id: exported.id,
                    bytes: exported.bytes,
                },
            )
            .await?;
        // Only record after both export & import succeed so a failed attempt
        // never blocks sibling workers from retrying auth import.
        copied.insert(target_dc);
        Ok(())
    }
}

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
    result: parking_lot::Mutex<Option<Result<V, UiError>>>,
    notify: Notify,
}

impl<V: Clone> SharedFlight<V> {
    pub(crate) fn new() -> Self {
        Self {
            result: parking_lot::Mutex::new(None),
            notify: Notify::new(),
        }
    }

    /// Publishes the outcome once. A late leader (or a drop guard) must not
    /// overwrite the first result a waiter may already have observed.
    pub(crate) fn complete(&self, result: Result<V, UiError>) {
        let mut slot = self.result.lock();
        if slot.is_none() {
            *slot = Some(result);
            drop(slot);
            self.notify.notify_waiters();
        }
    }

    /// The published outcome, if the leader already finished.
    pub(crate) fn result(&self) -> Option<Result<V, UiError>> {
        self.result.lock().clone()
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

/// Coalesces concurrent async operations sharing the same key (`K`) into one
/// leader execution. A cancelled leader removes its entry and completes the
/// flight with `CANCELLED` so waiters never hang.
pub(crate) struct FlightMap<K, V> {
    flights: parking_lot::Mutex<rustc_hash::FxHashMap<K, std::sync::Arc<SharedFlight<V>>>>,
}

impl<K, V> Default for FlightMap<K, V> {
    fn default() -> Self {
        Self::new()
    }
}

impl<K, V> FlightMap<K, V> {
    pub(crate) fn new() -> Self {
        Self {
            flights: parking_lot::Mutex::new(rustc_hash::FxHashMap::default()),
        }
    }
}

impl<K: Eq + std::hash::Hash + Clone, V: Clone> FlightMap<K, V> {
    pub(crate) async fn run<F, Fut>(&self, key: K, work: F) -> Result<V, UiError>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<V, UiError>>,
    {
        struct Guard<'a, K: Eq + std::hash::Hash + Clone, V: Clone> {
            map: &'a FlightMap<K, V>,
            key: K,
            flight: std::sync::Arc<SharedFlight<V>>,
            completed: bool,
        }

        impl<K: Eq + std::hash::Hash + Clone, V: Clone> Drop for Guard<'_, K, V> {
            fn drop(&mut self) {
                self.map.remove_if_same(&self.key, &self.flight);
                if !self.completed {
                    self.flight.complete(Err(cancelled_error()));
                }
            }
        }

        let (flight, is_leader) = {
            let mut map = self.flights.lock();
            if let Some(existing) = map.get(&key) {
                (std::sync::Arc::clone(existing), false)
            } else {
                let fresh = std::sync::Arc::new(SharedFlight::new());
                map.insert(key.clone(), std::sync::Arc::clone(&fresh));
                (fresh, true)
            }
        };

        if !is_leader {
            return flight.wait().await;
        }

        let mut guard = Guard {
            map: self,
            key,
            flight: std::sync::Arc::clone(&flight),
            completed: false,
        };
        let result = work().await;
        guard.completed = true;
        self.remove_if_same(&guard.key, &guard.flight);
        flight.complete(result.clone());
        result
    }

    fn remove_if_same(&self, key: &K, flight: &std::sync::Arc<SharedFlight<V>>)
    where
        K: Eq + std::hash::Hash,
    {
        let mut map = self.flights.lock();
        if map
            .get(key)
            .is_some_and(|existing| std::sync::Arc::ptr_eq(existing, flight))
        {
            map.remove(key);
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

enum SafeVariant {
    Request(tl::functions::upload::GetFile),
    PreDownloaded(Vec<u8>),
    PreFailed(String),
    Empty,
}

pub(crate) enum ChunkStep {
    Done(Option<Vec<u8>>),
    Next(Vec<u8>),
    RetryPrecise,
}

/// Non-panicking replacement for `grammers_client::Client::iter_download`.
/// Maps `upload::File::CdnRedirect` and missing migrate metadata to explicit `UiError`s
/// instead of panicking inside `grammers_client::client::files::DownloadIter`.
pub(crate) struct SafeDownloadIter {
    client: Client,
    done: bool,
    size: Option<usize>,
    shared_dc: std::sync::Arc<SharedDcState>,
    retried_auth_dcs: HashSet<i32>,
    variant: SafeVariant,
}

impl SafeDownloadIter {
    pub(crate) fn new<D: Downloadable>(client: Client, downloadable: &D) -> Self {
        let shared_dc = std::sync::Arc::new(SharedDcState::new(downloadable.dc_id()));
        Self::with_shared_dc(client, downloadable, shared_dc)
    }

    pub(crate) fn with_shared_dc<D: Downloadable>(
        client: Client,
        downloadable: &D,
        shared_dc: std::sync::Arc<SharedDcState>,
    ) -> Self {
        let (done, size, variant) = if let Some(data) = downloadable.to_data() {
            (false, Some(data.len()), SafeVariant::PreDownloaded(data))
        } else if let Some(location) = downloadable.to_raw_input_location() {
            (
                false,
                downloadable.size(),
                SafeVariant::Request(tl::functions::upload::GetFile {
                    precise: false,
                    cdn_supported: false,
                    location,
                    offset: 0,
                    limit: MAX_CHUNK_SIZE,
                }),
            )
        } else {
            (true, None, SafeVariant::PreFailed("media not downloadable".to_owned()))
        };
        Self {
            client,
            done,
            size,
            shared_dc,
            retried_auth_dcs: HashSet::new(),
            variant,
        }
    }

    pub(crate) fn skip_chunks(mut self, n: i32) -> Self {
        if n > 0 {
            if let SafeVariant::Request(request) = &mut self.variant {
                request.offset = request
                    .offset
                    .saturating_add((request.limit as i64).saturating_mul(n as i64));
            } else if let SafeVariant::PreDownloaded(data) = &mut self.variant {
                let skip = (n as usize).saturating_mul(MAX_CHUNK_SIZE as usize);
                data.drain(..skip.min(data.len()));
                self.done = data.is_empty();
            }
        }
        self
    }

    fn classify_response(
        size: Option<usize>,
        wire_limit: usize,
        raw_len: usize,
        request: &mut tl::functions::upload::GetFile,
        response: tl::enums::upload::File,
    ) -> Result<ChunkStep, UiError> {
        match response {
            tl::enums::upload::File::File(f) => {
                request.offset = request.offset.saturating_add(f.bytes.len() as i64);
                let finished = f.bytes.is_empty()
                    || size.is_some_and(|known| request.offset as u64 >= known as u64)
                    || (size.is_none() && raw_len < wire_limit);
                if finished {
                    Ok(ChunkStep::Done((!f.bytes.is_empty()).then_some(f.bytes)))
                } else {
                    Ok(ChunkStep::Next(f.bytes))
                }
            }
            tl::enums::upload::File::CdnRedirect(cdn) => {
                if !request.precise {
                    request.precise = true;
                    Ok(ChunkStep::RetryPrecise)
                } else {
                    tracing::warn!(
                        dc_id = cdn.dc_id,
                        offset = request.offset,
                        "Telegram returned upload::File::CdnRedirect despite cdn_supported = false"
                    );
                    Err(UiError::new(
                        "MEDIA_CDN_REDIRECT",
                        format!("Telegram redirected this file to CDN DC {}", cdn.dc_id),
                    ))
                }
            }
        }
    }

    pub(crate) async fn next(&mut self) -> Result<Option<Vec<u8>>, UiError> {
        if self.done {
            return if let SafeVariant::PreFailed(msg) =
                std::mem::replace(&mut self.variant, SafeVariant::Empty)
            {
                Err(UiError::new("MEDIA_EMPTY", msg))
            } else {
                Ok(None)
            };
        }

        let request = match &mut self.variant {
            SafeVariant::Request(r) => r,
            SafeVariant::PreDownloaded(data) => {
                self.done = true;
                return Ok(Some(std::mem::take(data)));
            }
            SafeVariant::PreFailed(msg) => {
                self.done = true;
                return Err(UiError::new("MEDIA_EMPTY", std::mem::take(msg)));
            }
            SafeVariant::Empty => return Ok(None),
        };

        for _attempt in 0..MAX_DOWNLOAD_RETRIES {
            let dc = self.shared_dc.current_dc();
            let mut wire = (*request).clone();
            let prefix = (wire.offset % 4096) as usize;
            wire.offset -= prefix as i64;
            let room = (1_048_576 - wire.offset % 1_048_576) as i32;
            if wire.limit > room {
                wire.precise = true;
                wire.limit = room;
            }
            let reply = if let Some(dc) = dc {
                self.client.invoke_in_dc(dc, &wire).await
            } else {
                self.client.invoke(&wire).await
            };
            match reply {
                Ok(mut file) => {
                    let raw_len = match &file {
                        tl::enums::upload::File::File(part) => part.bytes.len(),
                        tl::enums::upload::File::CdnRedirect(_) => wire.limit.max(0) as usize,
                    };
                    if let tl::enums::upload::File::File(part) = &mut file {
                        let overlap = prefix.min(part.bytes.len());
                        part.bytes.drain(..overlap);
                    }
                    match Self::classify_response(self.size, wire.limit.max(0) as usize, raw_len, request, file) {
                        Ok(ChunkStep::Done(bytes)) => {
                            self.done = true;
                            return Ok(bytes);
                        }
                        Ok(ChunkStep::Next(bytes)) => return Ok(Some(bytes)),
                        Ok(ChunkStep::RetryPrecise) => continue,
                        Err(err) => {
                            self.done = true;
                            return Err(err);
                        }
                    }
                }
                Err(InvocationError::Rpc(err)) if err.name == "AUTH_KEY_UNREGISTERED" => {
                    let Some(dc) = dc else {
                        self.done = true;
                        return Err(InvocationError::Rpc(err).into());
                    };
                    if self.retried_auth_dcs.contains(&dc) {
                        self.done = true;
                        return Err(UiError::new(
                            "AUTH_KEY_UNREGISTERED",
                            format!("authorization copy to DC {dc} did not authenticate"),
                        ));
                    }
                    if let Err(copy_err) = self.shared_dc.ensure_auth_in_dc(&self.client, dc).await {
                        self.done = true;
                        return Err(copy_err);
                    }
                    self.retried_auth_dcs.insert(dc);
                    continue;
                }
                Err(InvocationError::Rpc(err)) if err.code == FILE_MIGRATE_ERROR => {
                    let Some(next_dc) = err.value else {
                        self.done = true;
                        return Err(InvocationError::Rpc(err).into());
                    };
                    self.shared_dc.set_dc(next_dc as i32);
                    continue;
                }
                Err(err) => {
                    self.done = true;
                    return Err(err.into());
                }
            }
        }

        self.done = true;
        Err(UiError::new(
            "NETWORK",
            "too many DC redirects while downloading file",
        ))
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

    #[test]
    fn cdn_redirect_retries_precise_then_returns_typed_error_without_panicking() {
        let mut req = tl::functions::upload::GetFile {
            precise: false,
            cdn_supported: false,
            location: tl::types::InputFileLocation {
                volume_id: 1,
                local_id: 2,
                secret: 3,
                file_reference: vec![],
            }
            .into(),
            offset: 0,
            limit: MAX_CHUNK_SIZE,
        };
        let cdn = tl::enums::upload::File::CdnRedirect(tl::types::upload::FileCdnRedirect {
            dc_id: 203,
            file_token: vec![1, 2],
            encryption_key: vec![0; 32],
            encryption_iv: vec![0; 16],
            file_hashes: vec![],
        });

        let first = SafeDownloadIter::classify_response(None, 4096, 4096, &mut req, cdn.clone());
        assert!(matches!(first, Ok(ChunkStep::RetryPrecise)));
        assert!(req.precise);

        let err = match SafeDownloadIter::classify_response(None, 4096, 4096, &mut req, cdn) {
            Ok(_) => panic!("second CdnRedirect must return typed error"),
            Err(e) => e,
        };
        assert_eq!(err.code, "MEDIA_CDN_REDIRECT");
    }

    #[test]
    fn boost_worker_count_maps_levels() {
        assert_eq!(boost_worker_count(0), 4);
        assert_eq!(boost_worker_count(1), 8);
        assert_eq!(boost_worker_count(2), 12);
        assert_eq!(boost_worker_count(99), 12);
    }

    #[test]
    fn shared_dc_state_propagates_migrated_dc() {
        let state = SharedDcState::new(Some(2));
        assert_eq!(state.current_dc(), Some(2));
        state.set_dc(4);
        assert_eq!(state.current_dc(), Some(4));
        state.set_dc(-1);
        assert_eq!(state.current_dc(), Some(4));
    }

    #[test]
    fn auto_download_guard_blocks_dangerous_and_optional_archives() {
        assert!(is_auto_download_blocked("payload.exe", true, false));
        assert!(is_auto_download_blocked("invoice.pdf.EXE  .. ", true, false));
        assert!(is_auto_download_blocked("setup.MSI", true, false));
        assert!(is_auto_download_blocked("run.ps1", true, false));
        assert!(is_auto_download_blocked("shortcut.lnk", true, false));
        assert!(is_auto_download_blocked("script.vbs", true, false));
        assert!(!is_auto_download_blocked("payload.exe", false, false));

        assert!(!is_auto_download_blocked("bundle.zip", true, false));
        assert!(is_auto_download_blocked("bundle.zip", true, true));
        assert!(is_auto_download_blocked("disk.ISO", true, true));

        assert!(!is_auto_download_blocked("photo.jpg", true, true));
        assert!(!is_auto_download_blocked("clip.mp4", true, true));
        assert!(!is_auto_download_blocked("voice.ogg", true, true));
        assert!(!is_auto_download_blocked("report.pdf", true, true));
        assert!(!is_auto_download_blocked("no_extension", true, true));
    }

    #[test]
    fn auto_download_guard_blocks_dangerous_and_archive_mime_types() {
        assert!(is_auto_download_blocked_with_mime(
            "innocent_no_ext",
            Some("application/x-msdownload"),
            true,
            false
        ));
        assert!(is_auto_download_blocked_with_mime(
            "notes.txt",
            Some("text/javascript; charset=utf-8"),
            true,
            false
        ));
        assert!(!is_auto_download_blocked_with_mime(
            "innocent_no_ext",
            Some("application/x-msdownload"),
            false,
            false
        ));
        assert!(!is_auto_download_blocked_with_mime(
            "archive_no_ext",
            Some("application/zip"),
            true,
            false
        ));
        assert!(is_auto_download_blocked_with_mime(
            "archive_no_ext",
            Some("application/zip"),
            true,
            true
        ));
        assert!(!is_auto_download_blocked_with_mime(
            "photo.jpg",
            Some("image/jpeg"),
            true,
            true
        ));
    }

    #[test]
    fn auto_download_guard_blocks_ads_drive_paths_unicode_ws_and_msixbundle() {
        assert!(is_auto_download_blocked(r"C:\temp\payload.exe", true, false));
        assert!(is_auto_download_blocked("file.txt:evil.exe", true, false));
        assert!(is_auto_download_blocked("photo.jpg:payload.zip", false, true));
        assert!(is_auto_download_blocked("evil.exe\u{00A0}.", true, false));
        assert!(is_auto_download_blocked("payload.msixbundle", true, false));
        assert!(is_auto_download_blocked_with_mime(
            "installer",
            Some("application/msixbundle"),
            true,
            false
        ));
        assert!(!is_auto_download_blocked("notes.txt::$DATA", true, true));
    }
}