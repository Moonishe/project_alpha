//! Authenticated range-cached media streaming over custom URI scheme `oximedia://`.
//!
//! Enables instant start and seeking on large (2–4 GB) video/audio messages without
//! downloading the whole file up front or passing binary blobs through JSON IPC.
//!
//! Security contract:
//! - Every app launch mints a fresh 32-byte random capability token (`rand::fill`).
//! - URLs (`/m/<token>/<slot>/<peer_id>/<message_id>`) are verified with constant-time
//!   comparison before touching any Telegram handle or disk cache.
//! - Rejects invalid slots (`tg::validate_slot`) and locked hidden slots
//!   (`tg.security.is_slot_hidden_now`).
//! - Never reads from or evicts `deleted_media/` (Anti-Delete retention invariant).
//! - Caps each HTTP `206 Partial Content` slice to [`MAX_STREAM_SLICE`] (1 MiB) and
//!   sets `Cache-Control: no-store` + `Cross-Origin-Resource-Policy: cross-origin`
//!   (required because `http://tauri.localhost` and `http://oximedia.localhost` are
//!   distinct origins in WebView2; access is gated by the 32-byte per-launch token).

use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use grammers_client::{media::Media, tl};
use tauri::Manager;

use crate::error::UiError;
use crate::tg::Telegram;

pub const SCHEME: &str = "oximedia";
/// Maximum bytes returned in a single HTTP 206 range response (keeps RAM tiny).
pub const MAX_STREAM_SLICE: u64 = 1024 * 1024;
/// Fixed Telegram `upload.getFile` chunk size stored in `stream_chunks/`.
const CACHE_CHUNK_SIZE: u64 = 512 * 1024;
/// Soft cap on cached `stream_chunks/` entries per slot (≈ 128 MiB).
const MAX_CACHED_CHUNKS: usize = 256;
/// Abandoned `.tmp` stream chunks older than this are swept during pruning.
const STALE_STREAM_TMP_AGE: Duration = Duration::from_secs(5 * 60);

/// Coalesced per-directory stream-chunk pruning queue: guarantees at most ONE
/// background blocking worker scans `stream_chunks/` at a time while never
/// dropping a slot's pending prune request or concurrent new writes.
static STREAM_PRUNE_QUEUE: OnceLock<
    parking_lot::Mutex<(bool, rustc_hash::FxHashSet<PathBuf>)>,
> = OnceLock::new();

/// Caps concurrent detached chunk-publication writes (max 8 × 512 KiB = 4 MiB)
/// so rapid caller cancellations cannot stack unbounded buffers or leases.
static STREAM_PUBLISH_SEM: OnceLock<Arc<tokio::sync::Semaphore>> = OnceLock::new();

type StreamChunkKey = (String, u64, i64, i32, i64, u64);
type StreamMetaKey = (String, u64, i64, i32);

static STREAM_CHUNK_FLIGHTS: OnceLock<crate::download::FlightMap<StreamChunkKey, Arc<Vec<u8>>>> =
    OnceLock::new();
static STREAM_META_FLIGHTS: OnceLock<crate::download::FlightMap<StreamMetaKey, DocMeta>> =
    OnceLock::new();

fn stream_chunk_flights() -> &'static crate::download::FlightMap<StreamChunkKey, Arc<Vec<u8>>> {
    STREAM_CHUNK_FLIGHTS.get_or_init(crate::download::FlightMap::new)
}

fn stream_meta_flights() -> &'static crate::download::FlightMap<StreamMetaKey, DocMeta> {
    STREAM_META_FLIGHTS.get_or_init(crate::download::FlightMap::new)
}

fn enqueue_stream_prune(dir: PathBuf) {
    let lock = STREAM_PRUNE_QUEUE.get_or_init(|| {
        parking_lot::Mutex::new((false, rustc_hash::FxHashSet::default()))
    });
    let should_spawn = {
        let mut state = lock.lock();
        state.1.insert(dir);
        if state.0 {
            false
        } else {
            state.0 = true;
            true
        }
    };
    if !should_spawn {
        return;
    }
    tokio::task::spawn_blocking(move || {
        loop {
            let batch: Vec<PathBuf> = {
                let mut state = lock.lock();
                if state.1.is_empty() {
                    state.0 = false;
                    return;
                }
                state.1.drain().collect()
            };
            for dir in batch {
                prune_stream_chunks_dir(&dir);
            }
        }
    });
}

/// Cancellation-safe RAII cleanup for an in-flight `.tmp` chunk file.
struct TempChunkGuard {
    path: Option<PathBuf>,
}

impl TempChunkGuard {
    fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }
    fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for TempChunkGuard {
    fn drop(&mut self) {
        if let Some(path) = self.path.take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

static CAPABILITY_TOKEN: OnceLock<String> = OnceLock::new();

pub fn capability_token() -> &'static str {
    CAPABILITY_TOKEN
        .get_or_init(|| {
            let mut raw = [0u8; 32];
            rand::fill(&mut raw);
            hex::encode(raw)
        })
        .as_str()
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Builds the platform-correct WebView URL for streaming `(slot, peer_id, message_id)`.
pub fn build_stream_url(slot: &str, peer_id: i64, message_id: i32) -> Result<String, UiError> {
    crate::tg::validate_slot(slot)?;
    if message_id <= 0 {
        return Err(UiError::new("STREAM_INVALID", "invalid message id"));
    }
    let tok = capability_token();
    #[cfg(windows)]
    let url = format!("http://{SCHEME}.localhost/m/{tok}/{slot}/{peer_id}/{message_id}");
    #[cfg(not(windows))]
    let url = format!("{SCHEME}://localhost/m/{tok}/{slot}/{peer_id}/{message_id}");
    Ok(url)
}

#[derive(Debug, PartialEq, Eq)]
struct ParsedStreamPath {
    token: String,
    slot: String,
    peer_id: i64,
    message_id: i32,
}

fn parse_stream_path(path: &str) -> Option<ParsedStreamPath> {
    let trimmed = path.trim_start_matches('/');
    let mut parts = trimmed.split('/');
    if parts.next()? != "m" {
        return None;
    }
    let token = parts.next()?.to_owned();
    let slot = parts.next()?.to_owned();
    let peer_id = parts.next()?.parse::<i64>().ok()?;
    let message_id = parts.next()?.parse::<i32>().ok()?;
    if parts.next().is_some() || token.len() != 64 || message_id <= 0 {
        return None;
    }
    if crate::tg::validate_slot(&slot).is_err() {
        return None;
    }
    Some(ParsedStreamPath {
        token,
        slot,
        peer_id,
        message_id,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ByteRange {
    pub start: u64,
    pub end: u64,
    pub partial: bool,
}

/// Parses a single RFC 9110 `Range: bytes=...` header against `total` bytes,
/// capping the returned slice to [`MAX_STREAM_SLICE`].
pub fn parse_http_range(header: Option<&str>, total: u64) -> Result<ByteRange, ()> {
    if total == 0 {
        return Err(());
    }
    let Some(raw) = header.map(str::trim) else {
        let end = (total - 1).min(MAX_STREAM_SLICE - 1);
        return Ok(ByteRange {
            start: 0,
            end,
            partial: end + 1 < total,
        });
    };
    let (unit, rest) = raw.split_once('=').ok_or(())?;
    if !unit.eq_ignore_ascii_case("bytes") {
        return Err(());
    }
    let spec = rest.trim();
    // Multi-range requests are rejected in favor of a single clamped range.
    if !spec.bytes().all(|b| b.is_ascii_digit() || b == b'-') {
        return Err(());
    }
    let (start_s, end_s) = spec.split_once('-').ok_or(())?;
    let (start, req_end) = if start_s.is_empty() {
        let suffix = end_s.trim().parse::<u64>().map_err(|_| ())?;
        if suffix == 0 {
            return Err(());
        }
        // Capping a suffix must keep the document tail, including the seek index.
        let s = total.saturating_sub(suffix.min(MAX_STREAM_SLICE));
        (s, total - 1)
    } else {
        let s = start_s.trim().parse::<u64>().map_err(|_| ())?;
        if s >= total {
            return Err(());
        }
        let e = if end_s.trim().is_empty() {
            total - 1
        } else {
            let parsed = end_s.trim().parse::<u64>().map_err(|_| ())?;
            if parsed < s {
                return Err(());
            }
            parsed.min(total - 1)
        };
        (s, e)
    };
    let clamped_end = req_end.min(start.saturating_add(MAX_STREAM_SLICE - 1)).min(total - 1);
    Ok(ByteRange {
        start,
        end: clamped_end,
        partial: true,
    })
}

const CORP_POLICY: &str = "cross-origin";

pub(crate) fn error_response(status: u16, msg: &str) -> tauri::http::Response<Vec<u8>> {
    tauri::http::Response::builder()
        .status(status)
        .header("Content-Type", "text/plain; charset=utf-8")
        .header("Content-Length", msg.len().to_string())
        .header("Cache-Control", "no-store")
        .header("Cross-Origin-Resource-Policy", CORP_POLICY)
        .body(msg.as_bytes().to_vec())
        .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
}

/// Per RFC 9110 §14.2, `HEAD` ignores `Range` and reports the full representation size (`200 OK`).
pub(crate) fn build_head_response(mime: &str, total: u64) -> tauri::http::Response<Vec<u8>> {
    tauri::http::Response::builder()
        .status(200)
        .header("Content-Type", mime)
        .header("Accept-Ranges", "bytes")
        .header("Content-Length", total.to_string())
        .header("Cache-Control", "no-store")
        .header("Cross-Origin-Resource-Policy", CORP_POLICY)
        .body(Vec::new())
        .unwrap_or_else(|_| error_response(500, "Response build error"))
}

fn chunk_cache_filename(peer_id: i64, message_id: i32, doc_id: i64, chunk_idx: u64) -> String {
    format!("{peer_id}_{message_id}_{doc_id}_{chunk_idx}.bin")
}

fn expected_chunk_len(total: u64, index: u64) -> Option<usize> {
    let remaining = total.checked_sub(index.checked_mul(CACHE_CHUNK_SIZE)?)?;
    (remaining > 0).then_some(remaining.min(CACHE_CHUNK_SIZE) as usize)
}

// HTTP end offsets are inclusive. Both the first and last cache block can
// contribute just a few bytes to a seek, even when each contains 512 KiB.
fn chunk_span(range: ByteRange, index: u64, expected: usize) -> Option<Range<usize>> {
    let offset = index.checked_mul(CACHE_CHUNK_SIZE)?;
    let start = range.start.saturating_sub(offset);
    let end = range.end.checked_sub(offset)?.saturating_add(1).min(expected as u64);
    (start < end).then_some(start as usize..end as usize)
}

// Keep directory handles alive throughout each operation, as in message eviction.
// Validate each parent before creating a child, including the account directory.
fn stream_dirs(dir: &Path, create: bool) -> Option<[crate::media_cache::CacheDirectory; 3]> {
    use crate::media_cache::open_directory;
    let slot = dir.parent()?;
    let root = slot.parent()?;
    if create {
        std::fs::create_dir_all(root).ok()?;
    }
    let root = open_directory(root, None).ok()??;
    if create {
        std::fs::create_dir_all(slot).ok()?;
    }
    let slot = open_directory(slot, Some(&root)).ok()??;
    if create {
        std::fs::create_dir_all(dir).ok()?;
    }
    let chunks = open_directory(dir, Some(&slot)).ok()??;
    Some([root, slot, chunks])
}

// Full-file names lack a document id. Remember only downloads witnessed during
// this session and bind each one to the winning partial's filesystem identity.
// The registry never pins a file or prevents normal eviction.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct DownloadedVideo {
    id: i64,
    size: u64,
}

pub(crate) fn downloaded_video(media: &Media) -> Option<DownloadedVideo> {
    let Media::Document(media) = media else { return None };
    let tl::enums::Document::Document(doc) = media.raw.document.as_ref()? else { return None };
    if media.raw.ttl_seconds.is_some() || !doc.mime_type.starts_with("video/") || doc.size <= 0 {
        return None;
    }
    Some(DownloadedVideo { id: doc.id, size: doc.size as u64 })
}

#[derive(Clone, PartialEq, Eq)]
struct FileStamp {
    id: (u64, u64),
    modified: std::time::SystemTime,
}

fn file_stamp(file: &std::fs::File, size: u64) -> Option<FileStamp> {
    let meta = file.metadata().ok()?;
    if !meta.is_file() || crate::tg::is_link(&meta) || meta.len() != size {
        return None;
    }
    #[cfg(windows)]
    let id = {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle};
        let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
        // SAFETY: the open file outlives the call and the out parameter is read only on success.
        let info = unsafe {
            if GetFileInformationByHandle(file.as_raw_handle() as _, info.as_mut_ptr()) == 0 {
                return None;
            }
            info.assume_init()
        };
        (u64::from(info.dwVolumeSerialNumber),
         (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow))
    };
    #[cfg(unix)]
    let id = {
        use std::os::unix::fs::MetadataExt;
        (meta.dev(), meta.ino())
    };
    #[cfg(not(any(unix, windows)))]
    let id = (0, 0);
    (id.1 != 0).then_some(FileStamp { id, modified: meta.modified().ok()? })
}

#[derive(Clone)]
pub(crate) struct FullFile {
    slot: String,
    path: PathBuf,
    generation: u64,
    doc: DownloadedVideo,
    stamp: FileStamp,
}

static FULL_FILES: parking_lot::Mutex<std::collections::VecDeque<FullFile>> =
    parking_lot::Mutex::new(std::collections::VecDeque::new());

pub(crate) fn forget_slot(slot: &str) {
    FULL_FILES.lock().retain(|entry| entry.slot != slot);
}

impl FullFile {
    pub(crate) fn capture(slot: &str, partial: &Path, path: PathBuf, generation: u64, doc: DownloadedVideo) -> Option<Self> {
        let _dirs = stream_dirs(path.parent()?, false)?;
        if partial.parent() != path.parent() {
            return None;
        }
        let file = open_cached_file(partial, doc.size)?;
        let stamp = file_stamp(&file, doc.size)?;
        Some(Self { slot: slot.to_owned(), path, generation, doc, stamp })
    }

    pub(crate) fn remember(self) {
        let mut entries = FULL_FILES.lock();
        entries.retain(|entry| entry.path != self.path);
        entries.push_front(self);
        entries.truncate(128);
    }

    fn lookup(root: &Path, generation: u64, peer: i64, msg: i32, doc: DownloadedVideo) -> Option<Self> {
        let stem = format!("{peer}_{msg}");
        let dir = root.join("files");
        let entries = FULL_FILES.lock();
        entries.iter().find(|entry| {
            entry.generation == generation && entry.doc == doc && entry.path.parent() == Some(&dir)
                && entry.path.file_stem() == Some(std::ffi::OsStr::new(&stem))
        }).cloned()
    }

    fn read_range(&self, range: ByteRange) -> Option<Vec<u8>> {
        use std::io::{Read, Seek, SeekFrom};
        let len = range.end.checked_sub(range.start)?.checked_add(1)?;
        if range.end >= self.doc.size || len > MAX_STREAM_SLICE {
            return None;
        }
        let _dirs = stream_dirs(self.path.parent()?, false)?;
        let mut file = open_cached_file(&self.path, self.doc.size)?;
        if file_stamp(&file, self.doc.size)? != self.stamp {
            return None;
        }
        file.seek(SeekFrom::Start(range.start)).ok()?;
        let mut data = vec![0; len as usize];
        file.read_exact(&mut data).ok()?;
        (file_stamp(&file, self.doc.size)? == self.stamp).then_some(data)
    }
}

fn open_cached_file(path: &Path, size: u64) -> Option<std::fs::File> {
    let valid = |m: &std::fs::Metadata| {
        m.is_file() && !crate::tg::is_link(m) && m.len() == size
    };
    if !valid(&std::fs::symlink_metadata(&path).ok()?) {
        return None;
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = opts.open(&path).ok()?;
    if !valid(&file.metadata().ok()?) {
        return None;
    }
    Some(file)
}

async fn read_cached_with_lease(
    lease: &crate::media_cache::Lease,
    read: impl FnOnce() -> Option<Vec<u8>> + Send + 'static,
) -> Option<Vec<u8>> {
    let lease = lease.clone();
    tokio::task::spawn_blocking(move || {
        let _lease = lease;
        read()
    })
    .await
    .ok()?
}

fn read_cached_chunk_bounded(path: &Path, expected: usize, span: Range<usize>) -> Option<Vec<u8>> {
    use std::io::{Read, Seek, SeekFrom};
    if span.is_empty() || span.end > expected || expected > CACHE_CHUNK_SIZE as usize {
        return None;
    }
    let _dirs = stream_dirs(path.parent()?, false)?;
    let mut file = open_cached_file(path, expected as u64)?;
    if span.start != 0 {
        file.seek(SeekFrom::Start(span.start as u64)).ok()?;
    }
    let mut buf = vec![0; span.len()];
    file.read_exact(&mut buf).ok()?;
    (file.metadata().ok()?.len() == expected as u64).then_some(buf)
}

fn prune_stream_chunks_dir(dir: &Path) {
    let Some(_dirs) = stream_dirs(dir, false) else { return };
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut newest: std::collections::BinaryHeap<std::cmp::Reverse<(std::time::SystemTime, PathBuf)>> =
        std::collections::BinaryHeap::with_capacity(MAX_CACHED_CHUNKS.saturating_add(1));
    for e in rd.flatten() {
        let p = e.path();
        let ext = p.extension().and_then(|s| s.to_str());
        if !matches!(ext, Some("tmp" | "bin")) {
            continue;
        }
        // DirEntry metadata does not follow links and reuses directory data on Windows.
        let Ok(meta) = e.metadata() else {
            continue;
        };
        if !meta.is_file() || crate::tg::is_link(&meta) {
            continue;
        }
        let mtime = meta.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH);
        if ext == Some("tmp") {
            if mtime
                .elapsed()
                .is_ok_and(|age| age >= STALE_STREAM_TMP_AGE)
            {
                let _ = std::fs::remove_file(&p);
            }
            continue;
        }
        if ext == Some("bin") {
            if newest.len() < MAX_CACHED_CHUNKS {
                newest.push(std::cmp::Reverse((mtime, p)));
            } else if newest
                .peek()
                .is_some_and(|std::cmp::Reverse((oldest, _))| mtime > *oldest)
            {
                if let Some(std::cmp::Reverse((_, evicted))) = newest.pop() {
                    let _ = std::fs::remove_file(evicted);
                }
                newest.push(std::cmp::Reverse((mtime, p)));
            } else {
                let _ = std::fs::remove_file(p);
            }
        }
    }
}

#[derive(Clone)]
struct DocMeta {
    id: i64,
    access_hash: i64,
    file_reference: Vec<u8>,
    size: u64,
    dc_id: i32,
    mime: String,
}

async fn fetch_doc_meta(
    handles: &crate::tg::Handles,
    peer_id: i64,
    message_id: i32,
) -> Result<DocMeta, UiError> {
    let peer = crate::chats::resolve_peer(handles, peer_id).await?;
    let msgs = crate::download::timed(
        "stream metadata",
        crate::download::METADATA_TIMEOUT,
        async {
            handles
                .client
                .get_messages_by_id(peer, &[message_id])
                .await
                .map_err(UiError::from)
        },
    )
    .await?;
    let Some(msg) = msgs.into_iter().flatten().next() else {
        return Err(UiError::new("STREAM_NOT_FOUND", "message not found"));
    };
    let Some(Media::Document(doc_media)) = msg.media() else {
        return Err(UiError::new("STREAM_UNSUPPORTED", "message has no streamable document"));
    };
    if doc_media.raw.ttl_seconds.is_some() {
        return Err(UiError::new(
            "STREAM_UNSUPPORTED",
            "TTL / view-once media cannot be streamed or cached in stream_chunks",
        ));
    }
    let Some(tl::enums::Document::Document(doc)) = doc_media.raw.document else {
        return Err(UiError::new("STREAM_UNSUPPORTED", "document empty"));
    };
    let size = u64::try_from(doc.size)
        .ok()
        .filter(|&s| s > 0)
        .ok_or_else(|| UiError::new("STREAM_UNSUPPORTED", "invalid document size"))?;
    let mime = if doc.mime_type.trim().is_empty() {
        "application/octet-stream".to_owned()
    } else {
        doc.mime_type
    };
    Ok(DocMeta {
        id: doc.id,
        access_hash: doc.access_hash,
        file_reference: doc.file_reference,
        size,
        dc_id: doc.dc_id,
        mime,
    })
}

#[cfg(test)]
async fn publish_chunk_if_current(
    tg: &Telegram,
    slot: &str,
    generation: u64,
    chunk_dir: &Path,
    chunk_path: &Path,
    peer_id: i64,
    message_id: i32,
    doc_id: i64,
    chunk_idx: u64,
    bytes: &[u8],
) -> bool {
    let Ok((_, lease)) = tg
        .begin_message_cache_access(Some(slot), peer_id, message_id)
        .await
    else {
        return false;
    };
    publish_chunk_with_lease(
        tg,
        slot,
        generation,
        chunk_dir,
        chunk_path,
        peer_id,
        message_id,
        doc_id,
        chunk_idx,
        Arc::new(bytes.to_vec()),
        lease,
    )
    .await
}

fn replace_stream_chunk(temp: &Path, destination: &Path) -> std::io::Result<()> {
    match std::fs::symlink_metadata(destination) {
        Ok(meta) if !meta.is_file() || crate::tg::is_link(&meta) => {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "stream cache target is not a regular file",
            ));
        }
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => return Err(err),
    }
    crate::config::replace_file(temp, destination)
}

#[allow(clippy::too_many_arguments)]
async fn publish_chunk_with_lease(
    tg: &Telegram,
    slot: &str,
    generation: u64,
    chunk_dir: &Path,
    chunk_path: &Path,
    peer_id: i64,
    message_id: i32,
    doc_id: i64,
    chunk_idx: u64,
    bytes: Arc<Vec<u8>>,
    cache_lease: crate::media_cache::Lease,
) -> bool {
    if bytes.is_empty()
        || !tg.slot_is_current(slot, generation)
        || tg.security.is_slot_hidden_now(slot)
    {
        return false;
    }
    let sem = STREAM_PUBLISH_SEM
        .get_or_init(|| Arc::new(tokio::sync::Semaphore::new(8)));
    let Ok(publish_permit) = sem.clone().try_acquire_owned() else {
        return false;
    };
    // Reuse `tg.lock_slot_db(slot)` (held by `forget_account` across `bump_lifecycle`
    // and `erase_account_dir`) so `create_dir_all` can NEVER resurrect a deleted
    // `media/<slot>` directory concurrently with logout/wipe.
    let slot_guard = tg.lock_slot_db(slot).await;
    if !tg.slot_is_current(slot, generation) || tg.security.is_slot_hidden_now(slot) {
        return false;
    }
    let chunk_dir_owned = chunk_dir.to_path_buf();
    let chunk_path_owned = chunk_path.to_path_buf();
    // Run the entire atomic temp-write + rename inside one `spawn_blocking` task
    // owning `slot_guard`, `cache_lease`, and `publish_permit`, so caller
    // cancellation cannot release guards early or leave an unguarded `.tmp`.
    tokio::task::spawn_blocking(move || {
        let _publish_permit = publish_permit;
        let _cache_lease = cache_lease;
        let _slot_guard = slot_guard;
        let Some(_dirs) = stream_dirs(&chunk_dir_owned, true) else { return false };
        let mut nonce = [0u8; 8];
        rand::fill(&mut nonce);
        let tmp = chunk_dir_owned.join(format!(
            "{peer_id}_{message_id}_{doc_id}_{chunk_idx}.{}.{:016x}.tmp",
            std::process::id(),
            u64::from_le_bytes(nonce),
        ));
        let Ok(mut file) = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
        else {
            return false;
        };
        let mut tmp_guard = TempChunkGuard::new(tmp.clone());
        use std::io::Write;
        let wrote_ok = file.write_all(&bytes).is_ok() && file.flush().is_ok();
        drop(file);
        if !wrote_ok {
            return false;
        }
        if replace_stream_chunk(&tmp, &chunk_path_owned).is_err() {
            return false;
        }
        tmp_guard.disarm();
        drop(_dirs);
        drop(_slot_guard);
        drop(_cache_lease);
        drop(_publish_permit);
        enqueue_stream_prune(chunk_dir_owned);
        true
    })
    .await
    .unwrap_or(false)
}

async fn fetch_chunk_bytes(
    tg: &Telegram,
    handles: &crate::tg::Handles,
    doc: &DocMeta,
    parsed: &ParsedStreamPath,
    chunk_dir: &Path,
    chunk_idx: u64,
    range: ByteRange,
    cache_lease: &crate::media_cache::Lease,
) -> Result<(Vec<u8>, Range<usize>), UiError> {
    let is_current = || {
        tg.slot_is_current(&handles.slot, handles.generation)
            && !tg.security.is_slot_hidden_now(&handles.slot)
    };
    if !is_current() {
        return Err(UiError::new("ACCOUNT_GONE", "account lifecycle changed"));
    }
    let (peer_id, message_id) = (parsed.peer_id, parsed.message_id);
    let chunk_path = chunk_dir.join(chunk_cache_filename(peer_id, message_id, doc.id, chunk_idx));
    let expected = expected_chunk_len(doc.size, chunk_idx)
        .ok_or_else(|| UiError::new("STREAM_INVALID", "invalid chunk offset"))?;
    let span = chunk_span(range, chunk_idx, expected)
        .ok_or_else(|| UiError::new("STREAM_INVALID", "invalid chunk range"))?;
    let cached_span = span.clone();
    let path = chunk_path.clone();
    if let Some(cached) = read_cached_with_lease(cache_lease, move || {
        read_cached_chunk_bounded(&path, expected, cached_span)
    }).await {
        if !is_current() {
            return Err(UiError::new("ACCOUNT_GONE", "account lifecycle changed"));
        }
        return Ok((cached, 0..span.len()));
    }
    let offset = chunk_idx.saturating_mul(CACHE_CHUNK_SIZE);
    let flight_key: StreamChunkKey = (
        handles.slot.clone(),
        handles.generation,
        peer_id,
        message_id,
        doc.id,
        chunk_idx,
    );
    let mut local_doc = doc.clone();
    let bytes = stream_chunk_flights()
        .run(flight_key, || async {
            for attempt in 0..2 {
                if !is_current() {
                    return Err(UiError::new("ACCOUNT_GONE", "account lifecycle changed"));
                }
                let req = tl::functions::upload::GetFile {
                    precise: true,
                    cdn_supported: false,
                    location: tl::enums::InputFileLocation::InputDocumentFileLocation(
                        tl::types::InputDocumentFileLocation {
                            id: local_doc.id,
                            access_hash: local_doc.access_hash,
                            file_reference: local_doc.file_reference.clone(),
                            thumb_size: String::new(),
                        },
                    ),
                    offset: offset as i64,
                    limit: CACHE_CHUNK_SIZE as i32,
                };
                let rpc = crate::download::timed(
                    "stream chunk",
                    Duration::from_secs(25),
                    async {
                        handles
                            .client
                            .invoke_in_dc(local_doc.dc_id, &req)
                            .await
                            .map_err(UiError::from)
                    },
                )
                .await;
                if !is_current() {
                    return Err(UiError::new("ACCOUNT_GONE", "account lifecycle changed"));
                }
                match rpc {
                    Ok(tl::enums::upload::File::File(f)) => {
                        if f.bytes.len() != expected {
                            return Err(UiError::new(
                                "STREAM_SHORT_CHUNK",
                                "unexpected media chunk length",
                            ));
                        }
                        // The writer borrows the allocation via Arc, even if the request is cancelled.
                        let bytes = Arc::new(f.bytes);
                        let _ = publish_chunk_with_lease(
                            tg,
                            &handles.slot,
                            handles.generation,
                            chunk_dir,
                            &chunk_path,
                            peer_id,
                            message_id,
                            local_doc.id,
                            chunk_idx,
                            Arc::clone(&bytes),
                            cache_lease.clone(),
                        )
                        .await;
                        if !is_current() {
                            return Err(UiError::new("ACCOUNT_GONE", "account lifecycle changed"));
                        }
                        return Ok(bytes);
                    }
                    Ok(tl::enums::upload::File::CdnRedirect(_)) => {
                        return Err(UiError::new(
                            "MEDIA_CDN_REDIRECT",
                            "CDN redirect unsupported for stream",
                        ));
                    }
                    Err(err) if attempt == 0 && err.message.contains("FILE_REFERENCE") => {
                        // Transparently refresh stale file_reference once, refusing replaced media.
                        let refreshed = fetch_doc_meta(handles, peer_id, message_id).await?;
                        if refreshed.id != local_doc.id || refreshed.size != local_doc.size {
                            return Err(UiError::new(
                                "STREAM_MEDIA_CHANGED",
                                "message media changed during stream",
                            ));
                        }
                        local_doc = refreshed;
                    }
                    Err(err) => return Err(err),
                }
            }
            Err(UiError::new("STREAM_FAILED", "failed to fetch stream chunk"))
        })
        .await?;
    if !is_current() {
        return Err(UiError::new("ACCOUNT_GONE", "account lifecycle changed"));
    }
    Ok((Arc::unwrap_or_clone(bytes), span))
}

pub async fn handle_request<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    let head = request.method() == tauri::http::Method::HEAD;
    let response = route_request(app, request).await;
    finish_response(head, response)
}

/// HEAD has no body, including early failures in either media route. Preserve
/// the headers and the length of the equivalent GET representation.
fn finish_response(
    head: bool,
    mut response: tauri::http::Response<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    if head {
        response.body_mut().clear();
    }
    response
}

async fn route_request<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    let method = request.method().as_str();
    if method != "GET" && method != "HEAD" {
        return error_response(405, "Method Not Allowed");
    }
    if request.uri().path().starts_with("/p/") {
        return crate::profile_media::stream::handle_request(app, request).await;
    }
    let Some(parsed) = parse_stream_path(request.uri().path()) else {
        return error_response(404, "Not Found");
    };
    if !constant_time_eq(parsed.token.as_bytes(), capability_token().as_bytes()) {
        return error_response(403, "Forbidden");
    }
    let Some(tg) = app.try_state::<Telegram>() else {
        return error_response(503, "Backend unavailable");
    };
    if tg.security.is_slot_hidden_now(&parsed.slot) {
        return error_response(403, "Account hidden");
    }
    let range_hdr = request
        .headers()
        .get("range")
        .and_then(|v| v.to_str().ok());

    // Always resolve live `DocMeta` so TTL (`ttl_seconds`) and exact `doc.id`
    // identity (even on same-size media replacement) are strictly enforced on
    // every stream request, including those served from a complete local video.
    if !tg.settings.network_allowed() {
        return error_response(503, "Network blocked by fail-closed settings");
    }
    let cache_root = tg.cache_dir_for(&parsed.slot);
    let Ok(handles) = tg.handles_for(&parsed.slot).await else {
        return error_response(404, "Account not active");
    };
    let meta_key: StreamMetaKey = (
        handles.slot.clone(),
        handles.generation,
        parsed.peer_id,
        parsed.message_id,
    );
    let Ok(doc) = stream_meta_flights()
        .run(meta_key, || fetch_doc_meta(&handles, parsed.peer_id, parsed.message_id))
        .await
    else {
        return error_response(404, "Media not streamable");
    };
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return error_response(503, "Account switched");
    }
    if tg.security.is_slot_hidden_now(&parsed.slot) {
        return error_response(403, "Account hidden");
    }
    let total = doc.size;
    if method == "HEAD" {
        return build_head_response(&doc.mime, total);
    }
    let Ok(range) = parse_http_range(range_hdr, total) else {
        return tauri::http::Response::builder()
            .status(416)
            .header("Content-Range", format!("bytes */{total}"))
            .header("Cache-Control", "no-store")
            .header("Cross-Origin-Resource-Policy", CORP_POLICY)
            .body(Vec::new())
            .unwrap_or_else(|_| error_response(416, "Range Not Satisfiable"));
    };
    // One message lease protects the entire response, including all cache probes
    // and RPCs. Blocking workers keep their own reference across cancellation.
    let Ok((_, cache_lease)) = tg
        .begin_message_cache_access(Some(&handles.slot), parsed.peer_id, parsed.message_id)
        .await
    else {
        return error_response(502, "Upstream chunk fetch failed");
    };
    let video = DownloadedVideo { id: doc.id, size: total };
    if let Some(file) = FullFile::lookup(
        &cache_root, handles.generation, parsed.peer_id, parsed.message_id, video,
    ) {
        let cached = read_cached_with_lease(&cache_lease, move || file.read_range(range)).await;
        if !tg.slot_is_current(&handles.slot, handles.generation) {
            return error_response(503, "Account switched");
        }
        if tg.security.is_slot_hidden_now(&parsed.slot) {
            return error_response(403, "Account hidden");
        }
        if let Some(bytes) = cached {
            return build_slice_response(&doc.mime, total, range, bytes);
        }
    }

    let want_len = (range.end - range.start + 1) as usize;
    let chunk_dir = cache_root.join("stream_chunks");
    let first_chunk = range.start / CACHE_CHUNK_SIZE;
    let last_chunk = range.end / CACHE_CHUNK_SIZE;
    let mut out = Vec::new();
    for idx in first_chunk..=last_chunk {
        if !tg.slot_is_current(&handles.slot, handles.generation) {
            return error_response(503, "Account switched");
        }
        if tg.security.is_slot_hidden_now(&parsed.slot) {
            return error_response(403, "Account hidden");
        }
        let (bytes, span) = match fetch_chunk_bytes(
            &tg,
            &handles,
            &doc,
            &parsed,
            &chunk_dir,
            idx,
            range,
            &cache_lease,
        )
        .await
        {
            Ok(b) => b,
            Err(err) if err.code == "ACCOUNT_GONE" => {
                return if tg.security.is_slot_hidden_now(&parsed.slot) {
                    error_response(403, "Account hidden")
                } else {
                    error_response(503, "Account switched")
                };
            }
            Err(_) => return error_response(502, "Upstream chunk fetch failed"),
        };
        if !tg.slot_is_current(&handles.slot, handles.generation) {
            return error_response(503, "Account switched");
        }
        if tg.security.is_slot_hidden_now(&parsed.slot) {
            return error_response(403, "Account hidden");
        }
        if bytes.len() == want_len && first_chunk == last_chunk {
            out = bytes;
        } else {
            if out.is_empty() {
                out.reserve_exact(want_len);
            }
            out.extend_from_slice(&bytes[span]);
        }
    }
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return error_response(503, "Account switched");
    }
    if tg.security.is_slot_hidden_now(&parsed.slot) {
        return error_response(403, "Account hidden");
    }
    build_slice_response(&doc.mime, total, range, out)
}

pub(crate) fn build_slice_response(
    mime: &str,
    total: u64,
    range: ByteRange,
    out: Vec<u8>,
) -> tauri::http::Response<Vec<u8>> {
    if out.len() as u64 != range.end - range.start + 1 {
        return error_response(502, "Incomplete media slice");
    }
    let mut response = tauri::http::Response::builder();
    if range.partial {
        response = response.status(206).header(
            "Content-Range",
            format!("bytes {}-{}/{total}", range.start, range.end),
        );
    }
    response
        .header("Content-Type", mime)
        .header("Accept-Ranges", "bytes")
        .header("Content-Length", out.len().to_string())
        .header("Cache-Control", "no-store")
        .header("Cross-Origin-Resource-Policy", CORP_POLICY)
        .body(out)
        .unwrap_or_else(|_| error_response(500, "Response build error"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_video_reads_exact_ranges_only_for_the_published_file_and_document() {
        let root = std::env::temp_dir().join(format!("alpha-full-{}", rand::random::<u64>()));
        let slot = root.join("1");
        let dir = slot.join("files");
        std::fs::create_dir_all(&dir).unwrap();
        let partial = dir.join("8_9.123.part");
        let path = dir.join("8_9.mp4");
        let doc = DownloadedVideo { id: 10, size: CACHE_CHUNK_SIZE + 7 };
        let mut content = vec![3; CACHE_CHUNK_SIZE as usize];
        content.extend_from_slice(&[4; 7]);
        std::fs::write(&partial, &content).unwrap();
        let wrong_size = DownloadedVideo { size: doc.size + 1, ..doc };
        assert!(FullFile::capture("1", &partial, path.clone(), 1, wrong_size).is_none());
        let file = FullFile::capture("1", &partial, path.clone(), 1, doc).unwrap();
        std::fs::rename(&partial, &path).unwrap();
        file.remember();
        let replaced = DownloadedVideo { id: 11, ..doc };
        assert!(FullFile::lookup(&slot, 1, 8, 9, replaced).is_none());
        assert!(FullFile::lookup(&slot, 1, 8, 9, wrong_size).is_none());
        assert!(FullFile::lookup(&slot, 2, 8, 9, doc).is_none());
        assert!(FullFile::lookup(&root.join("2"), 1, 8, 9, doc).is_none());
        assert!(FullFile::lookup(&slot, 1, 8, 90, doc).is_none());
        let file = FullFile::lookup(&slot, 1, 8, 9, doc).unwrap();
        let span = |start, end| ByteRange { start, end, partial: true };
        let n = CACHE_CHUNK_SIZE;
        assert_eq!(file.read_range(span(0, n - 1)).unwrap(), &content[..n as usize]);
        assert_eq!(file.read_range(span(n, n + 6)).unwrap(), [4; 7]);
        assert_eq!(file.read_range(span(n - 1, n + 1)).unwrap(), [3, 4, 4]);
        assert_eq!(file.read_range(span(n + 6, n + 6)).unwrap(), [4]);
        assert!(file.read_range(span(n, n + 7)).is_none());
        assert!(file.read_range(span(1, 0)).is_none());
        assert!(file.read_range(span(0, u64::MAX)).is_none());
        std::fs::rename(&path, &partial).unwrap();
        assert!(file.read_range(span(0, n - 1)).is_none());
        std::fs::write(&path, vec![5; content.len()]).unwrap();
        assert!(file.read_range(span(0, n - 1)).is_none());
        forget_slot("other");
        assert!(FullFile::lookup(&slot, 1, 8, 9, doc).is_some());
        forget_slot("1");
        assert!(FullFile::lookup(&slot, 1, 8, 9, doc).is_none());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn chunk_length_tracks_document_boundaries_and_overflow() {
        let n = CACHE_CHUNK_SIZE;
        assert_eq!(expected_chunk_len(n + 17, 0), Some(n as usize));
        assert_eq!(expected_chunk_len(n + 17, 1), Some(17));
        assert_eq!(expected_chunk_len(n, 1), None);
        assert_eq!(expected_chunk_len(n, u64::MAX), None);
    }

    #[tokio::test]
    async fn cancelled_request_keeps_media_busy_until_blocking_read_exits() {
        let registry = crate::media_cache::Registry::default();
        let lease = registry.access("1", 2, 3).unwrap();
        let (started, running) = tokio::sync::oneshot::channel();
        let (finish, wait) = std::sync::mpsc::channel::<()>();
        let request = tokio::spawn(async move {
            read_cached_with_lease(&lease, move || {
                started.send(()).unwrap();
                let _ = wait.recv();
                None
            }).await
        });
        running.await.unwrap();
        request.abort();
        assert!(request.await.unwrap_err().is_cancelled());
        assert!(registry.evict("1", 2, &[3]).is_err());
        drop(finish);
    }

    #[test]
    fn short_seek_reads_only_the_requested_bytes_across_cache_blocks() {
        let root = std::env::temp_dir().join(format!("alpha-seek-{}", rand::random::<u64>()));
        let dir = root.join("1").join("stream_chunks");
        std::fs::create_dir_all(&dir).unwrap();
        let n = CACHE_CHUNK_SIZE as usize;
        let mut block = vec![0; n];
        block[..2].copy_from_slice(&[3, 4]);
        block[n - 2..].copy_from_slice(&[1, 2]);
        let path = dir.join("1_2_3_0.bin");
        std::fs::write(&path, block).unwrap();
        let range = ByteRange { start: CACHE_CHUNK_SIZE - 2, end: CACHE_CHUNK_SIZE + 1, partial: true };
        for (idx, bytes) in [(0, [1, 2]), (1, [3, 4])] {
            let span = chunk_span(range, idx, n).unwrap();
            let buf = read_cached_chunk_bounded(&path, n, span).unwrap();
            assert_eq!(buf, bytes);
            assert_eq!(buf.capacity(), bytes.len());
        }
        assert!(chunk_span(range, 2, n).is_none());
        assert!(chunk_span(range, u64::MAX, n).is_none());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn cached_chunk_must_have_exact_document_length() {
        let root = std::env::temp_dir().join(format!("alpha-stream-{}", rand::random::<u64>()));
        let dir = root.join("1").join("stream_chunks");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("1_2_3_0.bin");
        std::fs::write(&path, [7; 17]).unwrap();
        assert!(read_cached_chunk_bounded(&path, CACHE_CHUNK_SIZE as usize, 3..5).is_none());
        assert!(read_cached_chunk_bounded(&path, 16, 3..5).is_none());
        assert!(read_cached_chunk_bounded(&path, 17, 16..18).is_none());
        assert_eq!(read_cached_chunk_bounded(&path, 17, 0..17), Some(vec![7; 17]));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn parses_and_clamps_http_ranges() {
        let r = parse_http_range(Some("bytes=0-"), 10 * 1024 * 1024).unwrap();
        assert_eq!(r.start, 0);
        assert_eq!(r.end, MAX_STREAM_SLICE - 1);
        assert!(r.partial);

        let tail = parse_http_range(Some("bytes=-512"), 4096).unwrap();
        assert_eq!(tail.start, 3584);
        assert_eq!(tail.end, 4095);

        assert!(parse_http_range(Some("bytes=5000-6000"), 4096).is_err());
        assert!(parse_http_range(Some("bytes=0-1, 2-3"), 4096).is_err());
        assert!(parse_http_range(Some("items=0-5"), 4096).is_err());
    }

    #[test]
    fn slice_response_distinguishes_whole_partial_and_missing_bytes() {
        let response = |header, bytes| {
            build_slice_response("audio/ogg", 4, parse_http_range(header, 4).unwrap(), bytes)
        };
        let whole = response(None, vec![1; 4]);
        assert_eq!(whole.status(), 200);
        assert!(whole.headers().get("Content-Range").is_none());
        let partial = response(Some("bytes=-2"), vec![1; 2]);
        assert_eq!(partial.status(), 206);
        assert_eq!(partial.headers()["Content-Range"], "bytes 2-3/4");
        assert_eq!(response(Some("bytes=-2"), vec![1]).status(), 502);
    }

    #[test]
    fn oversized_suffix_still_returns_the_end_of_the_file() {
        let total = MAX_STREAM_SLICE * 3;
        let range = parse_http_range(Some(&format!("bytes=-{total}")), total).unwrap();
        assert_eq!(range.end, total - 1);
        assert_eq!(range.start, total - MAX_STREAM_SLICE);
    }

    #[test]
    fn byte_range_rejects_non_decimal_and_empty_values() {
        for value in ["bytes=+1-2", "bytes=0-+2", "bytes=-+1", "bytes=1 -2", ""] {
            assert!(parse_http_range(Some(value), 64).is_err(), "{value}");
        }
    }

    #[test]
    fn parses_stream_path_and_rejects_traversal() {
        let tok = "a".repeat(64);
        let ok = parse_stream_path(&format!("/m/{tok}/42/-100123456/77")).unwrap();
        assert_eq!(ok.slot, "42");
        assert_eq!(ok.peer_id, -100123456);
        assert_eq!(ok.message_id, 77);
        assert!(parse_stream_path(&format!("/m/{tok}/../1/2")).is_none());
        assert!(parse_stream_path("/m/short/42/1/2").is_none());
        assert!(parse_stream_path(&format!("/m/{tok}/42/1/0")).is_none());
    }

    #[test]
    fn head_response_is_200_with_full_length_and_cross_origin_corp() {
        let resp = build_head_response("video/mp4", 50 * 1024 * 1024);
        assert_eq!(resp.status(), 200);
        assert_eq!(resp.headers().get("content-length").unwrap(), &(50 * 1024 * 1024).to_string());
        assert!(resp.headers().get("content-range").is_none());
        assert_eq!(resp.headers().get("accept-ranges").unwrap(), "bytes");
        assert_eq!(resp.headers().get("cross-origin-resource-policy").unwrap(), "cross-origin");
        assert!(resp.body().is_empty());

        let err = error_response(403, "Forbidden");
        assert_eq!(err.headers().get("cross-origin-resource-policy").unwrap(), "cross-origin");
    }

    #[test]
    fn head_never_returns_error_text_or_changes_get_headers() {
        let msg = "Трек недоступен";
        for status in [403, 404, 503] {
            let get = finish_response(false, error_response(status, msg));
            let head = finish_response(true, error_response(status, msg));
            assert_eq!(get.status(), status);
            assert_eq!(get.body(), msg.as_bytes());
            assert_eq!(head.status(), get.status());
            assert_eq!(head.headers(), get.headers());
            assert_eq!(head.headers()["content-length"], msg.len().to_string());
            assert!(head.body().is_empty());
        }
        let head = finish_response(true, build_head_response("audio/mpeg", 12345));
        assert_eq!(head.headers()["content-length"], "12345");
        assert!(head.body().is_empty());
    }

    #[test]
    fn chunk_key_includes_doc_id_and_zero_byte_range_rejected() {
        assert_ne!(
            chunk_cache_filename(7, 10, 1001, 0),
            chunk_cache_filename(7, 10, 2002, 0),
        );
        assert_eq!(chunk_cache_filename(-10099, 5, 42, 3), "-10099_5_42_3.bin");
        assert!(parse_http_range(None, 0).is_err());
        assert!(parse_http_range(Some("bytes=0-0"), 0).is_err());
        assert!(parse_http_range(Some("bytes=-0"), 1024).is_err());
    }

    #[test]
    fn prune_skips_tmp_files_in_stream_chunks() {
        let mut suffix = [0u8; 8];
        rand::fill(&mut suffix);
        let dir = std::env::temp_dir().join(format!(
            "project_alpha_chunks_{}_{}",
            std::process::id(),
            u64::from_le_bytes(suffix)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let tmp = dir.join("1_2_3_0.1.abcd.tmp");
        std::fs::write(&tmp, b"inflight").unwrap();
        for i in 0..(MAX_CACHED_CHUNKS + 3) {
            std::fs::write(dir.join(format!("1_2_3_{i}.bin")), b"x").unwrap();
        }
        prune_stream_chunks_dir(&dir);
        assert!(tmp.exists(), "in-flight .tmp file must not be pruned");
        let bin_count = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("bin"))
            .count();
        assert_eq!(bin_count, MAX_CACHED_CHUNKS);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_existing_stream_chunk_is_atomically_replaced() {
        let mut suffix = [0u8; 8];
        rand::fill(&mut suffix);
        let dir = std::env::temp_dir().join(format!(
            "project_alpha_chunk_replace_{}_{}",
            std::process::id(),
            u64::from_le_bytes(suffix)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let destination = dir.join("8_9_10_0.bin");
        let temp = dir.join("8_9_10_0.123.abcdef.tmp");
        std::fs::write(&destination, b"corrupt").unwrap();
        std::fs::write(&temp, b"recovered").unwrap();

        replace_stream_chunk(&temp, &destination).unwrap();

        assert_eq!(std::fs::read(&destination).unwrap(), b"recovered");
        assert!(!temp.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn same_size_replaced_document_never_shares_chunk_cache_entry() {
        let old_doc = DocMeta {
            id: 100_001,
            access_hash: 1,
            file_reference: vec![1],
            size: 10 * 1024 * 1024,
            dc_id: 2,
            mime: "video/mp4".to_owned(),
        };
        let replaced_same_size = DocMeta {
            id: 100_002,
            ..old_doc.clone()
        };
        assert_eq!(old_doc.size, replaced_same_size.size);
        assert_ne!(
            chunk_cache_filename(10, 5, old_doc.id, 0),
            chunk_cache_filename(10, 5, replaced_same_size.id, 0),
        );
    }

    #[tokio::test]
    async fn publish_chunk_serialized_with_slot_erase_never_resurrects_parent_dir() {
        let mut suffix = [0u8; 8];
        rand::fill(&mut suffix);
        let root = std::env::temp_dir().join(format!(
            "project_alpha_stream_gen_{}_{}",
            std::process::id(),
            u64::from_le_bytes(suffix)
        ));
        let _ = std::fs::remove_dir_all(&root);
        let cache_root = root.join("cache").join("media");
        let tg = Arc::new(Telegram::new(
            root.join("config"),
            root.join("data"),
            cache_root.clone(),
        ));
        let slot = "42";
        let slot_dir = tg.cache_dir_for(slot);
        std::fs::create_dir_all(&slot_dir).unwrap();
        let initial_gen = tg.lifecycle_gen(slot);

        // Hold `lock_slot_db(slot)` just as `forget_account()` does during logout:
        // start `publish_chunk_if_current` while generation is still current (so its
        // fast pre-check passes and it blocks waiting on the per-slot guard).
        let erase_guard = tg.lock_slot_db(slot).await;
        let chunk_dir = slot_dir.join("stream_chunks");
        let chunk_path = chunk_dir.join(chunk_cache_filename(10, 5, 777, 0));
        let tg_pub = Arc::clone(&tg);
        let cd_pub = chunk_dir.clone();
        let cp_pub = chunk_path.clone();
        let pub_task = tokio::spawn(async move {
            publish_chunk_if_current(&tg_pub, slot, initial_gen, &cd_pub, &cp_pub, 10, 5, 777, 0, b"video").await
        });
        tokio::task::yield_now().await;

        // Complete the simulated logout erase while holding the shared guard:
        // bump lifecycle generation and remove the entire `media/<slot>` tree.
        tg.bump_lifecycle(slot);
        std::fs::remove_dir_all(&slot_dir).unwrap();
        drop(erase_guard);

        let published = pub_task.await.unwrap();
        assert!(!published, "publish resuming after logout must abort");
        assert!(!chunk_path.exists(), "chunk file must not be written");
        assert!(!chunk_dir.exists(), "stream_chunks/ must not be recreated");
        assert!(!slot_dir.exists(), "deleted parent media/<slot> dir must NOT be resurrected");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn parse_http_range_accepts_case_insensitive_bytes_unit() {
        let r1 = parse_http_range(Some("Bytes=0-99"), 500).unwrap();
        assert_eq!((r1.start, r1.end, r1.partial), (0, 99, true));
        let r2 = parse_http_range(Some("BYTES=10-20"), 500).unwrap();
        assert_eq!((r2.start, r2.end, r2.partial), (10, 20, true));
        let r3 = parse_http_range(Some("bYtEs=-50"), 500).unwrap();
        assert_eq!((r3.start, r3.end, r3.partial), (450, 499, true));
        assert!(parse_http_range(Some("items=0-9"), 500).is_err());
        assert!(parse_http_range(Some("bytes =0-9"), 500).is_err());
    }

    #[tokio::test]
    async fn concurrent_stream_chunk_flights_coalesce_per_key() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let flights = Arc::new(crate::download::FlightMap::<StreamChunkKey, Arc<Vec<u8>>>::new());
        let runs = Arc::new(AtomicUsize::new(0));
        let key: StreamChunkKey = ("slot1".to_owned(), 1, 100, 200, 300, 0);

        let fetch = |flights: Arc<crate::download::FlightMap<StreamChunkKey, Arc<Vec<u8>>>>,
                     runs: Arc<AtomicUsize>,
                     k: StreamChunkKey| async move {
            flights
                .run(k, || async move {
                    runs.fetch_add(1, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(25)).await;
                    Ok(Arc::new(vec![42u8; 16]))
                })
                .await
        };

        let (a, b, c) = tokio::join!(
            fetch(Arc::clone(&flights), Arc::clone(&runs), key.clone()),
            fetch(Arc::clone(&flights), Arc::clone(&runs), key.clone()),
            fetch(Arc::clone(&flights), Arc::clone(&runs), ("slot1".to_owned(), 2, 100, 200, 300, 0)),
        );
        assert_eq!(&*a.unwrap(), &[42u8; 16]);
        assert_eq!(&*b.unwrap(), &[42u8; 16]);
        assert_eq!(&*c.unwrap(), &[42u8; 16]);
        assert_eq!(runs.load(Ordering::SeqCst), 2);
    }
}
