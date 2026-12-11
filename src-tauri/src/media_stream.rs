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

use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use grammers_client::{media::Media, tl};
use tauri::Manager;
use tokio::io::AsyncReadExt;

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
    std::sync::Mutex<(bool, std::collections::HashSet<PathBuf>)>,
> = OnceLock::new();

/// Caps concurrent detached chunk-publication writes (max 8 × 512 KiB = 4 MiB)
/// so rapid caller cancellations cannot stack unbounded buffers or leases.
static STREAM_PUBLISH_SEM: OnceLock<std::sync::Arc<tokio::sync::Semaphore>> = OnceLock::new();

fn enqueue_stream_prune(dir: PathBuf) {
    let lock = STREAM_PRUNE_QUEUE.get_or_init(|| {
        std::sync::Mutex::new((false, std::collections::HashSet::new()))
    });
    let should_spawn = {
        let mut state = lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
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
                let mut state = lock
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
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

#[derive(Debug, PartialEq, Eq)]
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
    let Some(raw) = header.map(str::trim).filter(|s| !s.is_empty()) else {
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
    if spec.contains(',') {
        return Err(());
    }
    let (start_s, end_s) = spec.split_once('-').ok_or(())?;
    let (start, req_end) = if start_s.is_empty() {
        let suffix = end_s.trim().parse::<u64>().map_err(|_| ())?;
        if suffix == 0 {
            return Err(());
        }
        let s = total.saturating_sub(suffix);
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

fn error_response(status: u16, msg: &str) -> tauri::http::Response<Vec<u8>> {
    tauri::http::Response::builder()
        .status(status)
        .header("Content-Type", "text/plain; charset=utf-8")
        .header("Cache-Control", "no-store")
        .header("Cross-Origin-Resource-Policy", CORP_POLICY)
        .body(msg.as_bytes().to_vec())
        .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
}

/// Per RFC 9110 §14.2, `HEAD` ignores `Range` and reports the full representation size (`200 OK`).
fn build_head_response(mime: &str, total: u64) -> tauri::http::Response<Vec<u8>> {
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

async fn open_tokio_nofollow(path: &Path) -> std::io::Result<tokio::fs::File> {
    let mut opts = tokio::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(windows)]
    {
        // FILE_FLAG_OPEN_REPARSE_POINT prevents following a reparse point/symlink
        // swapped in between `symlink_metadata()` and `open()`.
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    opts.open(path).await
}

async fn read_cached_chunk_bounded(path: &Path) -> Option<Vec<u8>> {
    let meta = tokio::fs::symlink_metadata(path).await.ok()?;
    if !meta.is_file() || crate::tg::is_link(&meta) || meta.len() == 0 || meta.len() > CACHE_CHUNK_SIZE {
        return None;
    }
    let file = open_tokio_nofollow(path).await.ok()?;
    let handle_meta = file.metadata().await.ok()?;
    if !handle_meta.is_file() || handle_meta.file_type().is_symlink() || crate::tg::is_link(&handle_meta) {
        return None;
    }
    let mut buf = Vec::with_capacity(handle_meta.len().min(CACHE_CHUNK_SIZE) as usize);
    file.take(CACHE_CHUNK_SIZE.saturating_add(1))
        .read_to_end(&mut buf)
        .await
        .ok()?;
    if buf.is_empty() || buf.len() as u64 > CACHE_CHUNK_SIZE {
        return None;
    }
    if buf.capacity() > buf.len().saturating_add(64 * 1024) {
        buf.shrink_to_fit();
    }
    Some(buf)
}

fn prune_stream_chunks_dir(dir: &Path) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut newest: std::collections::BinaryHeap<std::cmp::Reverse<(std::time::SystemTime, PathBuf)>> =
        std::collections::BinaryHeap::with_capacity(MAX_CACHED_CHUNKS.saturating_add(1));
    for e in rd.flatten() {
        let p = e.path();
        let ext = p.extension().and_then(|s| s.to_str());
        let Ok(meta) = std::fs::symlink_metadata(&p) else {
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
        bytes,
        lease,
    )
    .await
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
    bytes: &[u8],
    cache_lease: crate::media_cache::Lease,
) -> bool {
    if bytes.is_empty()
        || !tg.slot_is_current(slot, generation)
        || tg.security.is_slot_hidden_now(slot)
    {
        return false;
    }
    let sem = STREAM_PUBLISH_SEM
        .get_or_init(|| std::sync::Arc::new(tokio::sync::Semaphore::new(8)));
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
    let bytes_owned = bytes.to_vec();
    // Run the entire atomic temp-write + rename inside one `spawn_blocking` task
    // owning `slot_guard`, `cache_lease`, and `publish_permit`, so caller
    // cancellation cannot release guards early or leave an unguarded `.tmp`.
    tokio::task::spawn_blocking(move || {
        let _publish_permit = publish_permit;
        let _cache_lease = cache_lease;
        let _slot_guard = slot_guard;
        if std::fs::create_dir_all(&chunk_dir_owned).is_err() {
            return false;
        }
        let mut nonce = [0u8; 8];
        rand::fill(&mut nonce);
        let tmp = chunk_dir_owned.join(format!(
            "{peer_id}_{message_id}_{doc_id}_{chunk_idx}.{}.{:016x}.tmp",
            std::process::id(),
            u64::from_le_bytes(nonce),
        ));
        let mut tmp_guard = TempChunkGuard::new(tmp.clone());
        let Ok(mut file) = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
        else {
            return false;
        };
        use std::io::Write;
        let wrote_ok = file.write_all(&bytes_owned).is_ok() && file.flush().is_ok();
        drop(file);
        if !wrote_ok {
            return false;
        }
        if std::fs::rename(&tmp, &chunk_path_owned).is_err() {
            return false;
        }
        tmp_guard.disarm();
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
    doc: &mut DocMeta,
    peer_id: i64,
    message_id: i32,
    chunk_dir: &Path,
    chunk_idx: u64,
) -> Result<Vec<u8>, UiError> {
    let is_current = || {
        tg.slot_is_current(&handles.slot, handles.generation)
            && !tg.security.is_slot_hidden_now(&handles.slot)
    };
    if !is_current() {
        return Err(UiError::new("ACCOUNT_GONE", "account lifecycle changed"));
    }
    // Hold the shared message-cache lease across cache probe, RPC, and chunk
    // publication so concurrent message eviction cannot be defeated by a late chunk.
    let (_, cache_lease) = tg
        .begin_message_cache_access(Some(&handles.slot), peer_id, message_id)
        .await?;
    let chunk_path = chunk_dir.join(chunk_cache_filename(peer_id, message_id, doc.id, chunk_idx));
    if let Some(cached) = read_cached_chunk_bounded(&chunk_path).await {
        if !is_current() {
            return Err(UiError::new("ACCOUNT_GONE", "account lifecycle changed"));
        }
        return Ok(cached);
    }
    let offset = chunk_idx.saturating_mul(CACHE_CHUNK_SIZE);

    for attempt in 0..2 {
        if !is_current() {
            return Err(UiError::new("ACCOUNT_GONE", "account lifecycle changed"));
        }
        let req = tl::functions::upload::GetFile {
            precise: true,
            cdn_supported: false,
            location: tl::enums::InputFileLocation::InputDocumentFileLocation(
                tl::types::InputDocumentFileLocation {
                    id: doc.id,
                    access_hash: doc.access_hash,
                    file_reference: doc.file_reference.clone(),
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
                    .invoke_in_dc(doc.dc_id, &req)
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
                if !f.bytes.is_empty() {
                    let _ = publish_chunk_with_lease(
                        tg,
                        &handles.slot,
                        handles.generation,
                        chunk_dir,
                        &chunk_path,
                        peer_id,
                        message_id,
                        doc.id,
                        chunk_idx,
                        &f.bytes,
                        cache_lease,
                    )
                    .await;
                }
                if !is_current() {
                    return Err(UiError::new("ACCOUNT_GONE", "account lifecycle changed"));
                }
                return Ok(f.bytes);
            }
            Ok(tl::enums::upload::File::CdnRedirect(_)) => {
                return Err(UiError::new("MEDIA_CDN_REDIRECT", "CDN redirect unsupported for stream"));
            }
            Err(err) if attempt == 0 && err.message.contains("FILE_REFERENCE") => {
                // Transparently refresh stale file_reference once, refusing replaced media.
                let refreshed = fetch_doc_meta(handles, peer_id, message_id).await?;
                if refreshed.id != doc.id || refreshed.size != doc.size {
                    return Err(UiError::new(
                        "STREAM_MEDIA_CHANGED",
                        "message media changed during stream",
                    ));
                }
                *doc = refreshed;
            }
            Err(err) => return Err(err),
        }
    }
    Err(UiError::new("STREAM_FAILED", "failed to fetch stream chunk"))
}

pub async fn handle_request<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    let method = request.method().as_str();
    if method != "GET" && method != "HEAD" {
        return error_response(405, "Method Not Allowed");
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
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);

    // Always resolve live `DocMeta` so TTL (`ttl_seconds`) and exact `doc.id`
    // identity (even on same-size media replacement) are strictly enforced on
    // every `oximedia://` request; fully downloaded files are played directly via
    // `message.mediaPath` without going through this custom scheme.
    if !tg.settings.network_allowed() {
        return error_response(503, "Network blocked by fail-closed settings");
    }
    let cache_root = tg.cache_dir_for(&parsed.slot);
    let Ok(handles) = tg.handles_for(&parsed.slot).await else {
        return error_response(404, "Account not active");
    };
    let Ok(mut doc) = fetch_doc_meta(&handles, parsed.peer_id, parsed.message_id).await else {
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
    let Ok(range) = parse_http_range(range_hdr.as_deref(), total) else {
        return tauri::http::Response::builder()
            .status(416)
            .header("Content-Range", format!("bytes */{total}"))
            .header("Cache-Control", "no-store")
            .header("Cross-Origin-Resource-Policy", CORP_POLICY)
            .body(Vec::new())
            .unwrap_or_else(|_| error_response(416, "Range Not Satisfiable"));
    };
    let want_len = (range.end - range.start + 1) as usize;

    let chunk_dir = cache_root.join("stream_chunks");
    let first_chunk = range.start / CACHE_CHUNK_SIZE;
    let last_chunk = range.end / CACHE_CHUNK_SIZE;
    let mut out = Vec::with_capacity(want_len);
    for idx in first_chunk..=last_chunk {
        if !tg.slot_is_current(&handles.slot, handles.generation) {
            return error_response(503, "Account switched");
        }
        if tg.security.is_slot_hidden_now(&parsed.slot) {
            return error_response(403, "Account hidden");
        }
        let bytes = match fetch_chunk_bytes(
            &tg,
            &handles,
            &mut doc,
            parsed.peer_id,
            parsed.message_id,
            &chunk_dir,
            idx,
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
        if idx < last_chunk && bytes.len() < CACHE_CHUNK_SIZE as usize {
            return error_response(502, "Short intermediate media chunk");
        }
        let chunk_start = idx * CACHE_CHUNK_SIZE;
        let rel_start = range.start.saturating_sub(chunk_start) as usize;
        let rel_end = ((range.end - chunk_start) + 1) as usize;
        if rel_start >= bytes.len() {
            break;
        }
        let take_end = rel_end.min(bytes.len());
        out.extend_from_slice(&bytes[rel_start..take_end]);
    }
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return error_response(503, "Account switched");
    }
    if tg.security.is_slot_hidden_now(&parsed.slot) {
        return error_response(403, "Account hidden");
    }
    if out.is_empty() {
        return error_response(502, "Empty media slice");
    }
    let actual_end = range.start + (out.len() as u64) - 1;
    tauri::http::Response::builder()
        .status(206)
        .header("Content-Type", &doc.mime)
        .header("Accept-Ranges", "bytes")
        .header("Content-Length", out.len().to_string())
        .header("Content-Range", format!("bytes {}-{actual_end}/{total}", range.start))
        .header("Cache-Control", "no-store")
        .header("Cross-Origin-Resource-Policy", CORP_POLICY)
        .body(out)
        .unwrap_or_else(|_| error_response(500, "Response build error"))
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let tg = std::sync::Arc::new(Telegram::new(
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
        let tg_pub = std::sync::Arc::clone(&tg);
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
}
