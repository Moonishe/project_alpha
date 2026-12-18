//! Audio/video transcription via Groq's OpenAI-compatible Whisper endpoint.
//!
//! Uses the shared Rust HTTP client with a small RFC 2046 `multipart/form-data`
//! encoder. Media is resolved through `chats::message_file`
//! and streamed into a single pre-sized upload buffer bounded to 24 MiB.

use std::path::Path;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde::Deserialize;
use tokio::sync::Semaphore;

use crate::error::UiError;
use crate::tg::Telegram;

const GROQ_TRANSCRIBE_URL: &str = "https://api.groq.com/openai/v1/audio/transcriptions";
const MAX_MEDIA_BYTES: u64 = 24 * 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = 1024 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(90);
const DEFAULT_MODEL: &str = "whisper-large-v3-turbo";

static BOUNDARY_SEQ: AtomicU64 = AtomicU64::new(1);
static TRANSCRIBE_SEM: OnceLock<Semaphore> = OnceLock::new();

#[derive(Deserialize)]
struct TranscriptionResponse {
    text: String,
}

#[derive(Deserialize)]
struct GroqErrorEnvelope {
    error: Option<GroqErrorDetail>,
}

#[derive(Deserialize)]
struct GroqErrorDetail {
    message: Option<String>,
}

fn sanitize_header_param(value: &str) -> String {
    value
        .chars()
        .filter(|&c| !matches!(c, '\r' | '\n' | '"' | '\\'))
        .collect()
}

fn mime_for_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .as_deref()
    {
        Some("ogg") | Some("oga") | Some("opus") => "audio/ogg",
        Some("mp3") => "audio/mpeg",
        Some("m4a") => "audio/mp4",
        Some("mp4") => "video/mp4",
        Some("webm") => "audio/webm",
        Some("wav") => "audio/wav",
        Some("flac") => "audio/flac",
        _ => "application/octet-stream",
    }
}

fn sanitize_field_value(value: &str, max_chars: usize) -> String {
    let cleaned: String = value.chars().filter(|c| !c.is_control()).collect();
    cleaned.trim().chars().take(max_chars).collect()
}

fn next_boundary() -> String {
    let seq = BOUNDARY_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mixed = nanos ^ (u128::from(seq) << 64) ^ u128::from(std::process::id());
    format!("project_alpha-groq-{seq:x}-{mixed:x}")
}

fn write_multipart_prefix(
    body: &mut Vec<u8>,
    boundary: &str,
    filename: &str,
    content_type: &str,
) {
    let safe_name = sanitize_header_param(if filename.trim().is_empty() {
        "audio.ogg"
    } else {
        filename.trim()
    });
    let safe_mime = sanitize_header_param(content_type);

    body.extend_from_slice(b"--");
    body.extend_from_slice(boundary.as_bytes());
    body.extend_from_slice(b"\r\nContent-Disposition: form-data; name=\"file\"; filename=\"");
    body.extend_from_slice(safe_name.as_bytes());
    body.extend_from_slice(b"\"\r\nContent-Type: ");
    body.extend_from_slice(safe_mime.as_bytes());
    body.extend_from_slice(b"\r\n\r\n");
}

fn write_multipart_suffix(
    body: &mut Vec<u8>,
    boundary: &str,
    model: &str,
    language: Option<&str>,
) {
    let sanitized_model = sanitize_field_value(model, 128);
    let effective_model = if sanitized_model.is_empty() {
        DEFAULT_MODEL
    } else {
        sanitized_model.as_str()
    };

    body.extend_from_slice(b"\r\n");

    let mut push_field = |name: &str, value: &str| {
        let safe_field = sanitize_header_param(name);
        body.extend_from_slice(b"--");
        body.extend_from_slice(boundary.as_bytes());
        body.extend_from_slice(b"\r\nContent-Disposition: form-data; name=\"");
        body.extend_from_slice(safe_field.as_bytes());
        body.extend_from_slice(b"\"\r\n\r\n");
        body.extend_from_slice(value.as_bytes());
        body.extend_from_slice(b"\r\n");
    };

    push_field("model", effective_model);
    if let Some(lang) = language
        .map(|l| sanitize_field_value(l, 16))
        .filter(|l| !l.is_empty() && !l.eq_ignore_ascii_case("auto"))
    {
        push_field("language", &lang);
    }
    push_field("response_format", "json");

    body.extend_from_slice(b"--");
    body.extend_from_slice(boundary.as_bytes());
    body.extend_from_slice(b"--\r\n");
}

/// Encodes an RFC 2046 `multipart/form-data` body for Groq audio transcription.
#[cfg(test)]
pub fn build_multipart_body(
    boundary: &str,
    filename: &str,
    content_type: &str,
    audio_bytes: &[u8],
    model: &str,
    language: Option<&str>,
) -> Vec<u8> {
    let cap = audio_bytes
        .len()
        .saturating_add(filename.len())
        .saturating_add(model.len())
        .saturating_add(512);
    let mut body = Vec::with_capacity(cap);
    write_multipart_prefix(&mut body, boundary, filename, content_type);
    body.extend_from_slice(audio_bytes);
    write_multipart_suffix(&mut body, boundary, model, language);
    body
}

/// Builds an RFC 2046 `multipart/form-data` body in a single allocation by
/// streaming up to `MAX_MEDIA_BYTES + 1` bytes directly after the prefix.
async fn build_multipart_from_reader<R: tokio::io::AsyncRead + Unpin>(
    reader: R,
    expected_len: u64,
    boundary: &str,
    filename: &str,
    content_type: &str,
    model: &str,
    language: Option<&str>,
) -> Result<Vec<u8>, UiError> {
    use tokio::io::AsyncReadExt;

    if expected_len > MAX_MEDIA_BYTES {
        return Err(UiError::new(
            "FILE_TOO_BIG",
            "media exceeds the 24 MiB transcription limit",
        ));
    }

    let cap = (expected_len as usize)
        .saturating_add(filename.len())
        .saturating_add(model.len())
        .saturating_add(512);
    let mut body = Vec::with_capacity(cap);
    write_multipart_prefix(&mut body, boundary, filename, content_type);
    let prefix_len = body.len();

    let mut limited = reader.take(MAX_MEDIA_BYTES + 1);
    limited.read_to_end(&mut body).await?;
    let actual_len = body.len() - prefix_len;

    if actual_len == 0 {
        return Err(UiError::new("MEDIA_EMPTY", "media file is empty"));
    }
    if actual_len as u64 > MAX_MEDIA_BYTES {
        body.truncate(prefix_len);
        return Err(UiError::new(
            "FILE_TOO_BIG",
            "media exceeds the 24 MiB transcription limit",
        ));
    }

    if actual_len as u64 != expected_len {
        return Err(UiError::new("MEDIA_CHANGED", "media size changed during transcription read"));
    }
    write_multipart_suffix(&mut body, boundary, model, language);
    Ok(body)
}

async fn read_multipart_from_file(
    path: &Path,
    boundary: &str,
    filename: &str,
    content_type: &str,
    model: &str,
    language: Option<&str>,
) -> Result<Vec<u8>, UiError> {
    let file = tokio::fs::File::open(path).await?;
    let meta = file.metadata().await?;
    build_multipart_from_reader(
        file,
        meta.len(),
        boundary,
        filename,
        content_type,
        model,
        language,
    )
    .await
}

/// Resolves/downloads a message's audio or video attachment and transcribes it
/// via Groq Whisper, returning the trimmed transcript.
pub async fn transcribe_media(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    message_id: i32,
    api_key: String,
    model: String,
    language: Option<String>,
) -> Result<String, UiError> {
    if !tg.settings.network_allowed() {
        return Err(UiError::new(
            "SETTINGS_UNAVAILABLE",
            "Settings are locked; network access is blocked",
        ));
    }

    if model.chars().nth(128).is_some()
        || language.as_deref().is_some_and(|s| s.chars().nth(16).is_some())
    {
        return Err(UiError::new("TRANSCRIBE_FAILED", "Model or language is too long"));
    }

    let key = api_key.trim();
    if key.is_empty() {
        return Err(UiError::new(
            "TRANSCRIBE_KEY_MISSING",
            "Groq API key is required",
        ));
    }
    if key.len() > 256 || key.chars().any(char::is_control) {
        return Err(UiError::new(
            "TRANSCRIBE_KEY_INVALID",
            "Groq API key contains invalid characters",
        ));
    }

    let _permit = TRANSCRIBE_SEM
        .get_or_init(|| Semaphore::new(2))
        .acquire()
        .await
        .map_err(|_| UiError::new("TRANSCRIBE_FAILED", "transcription queue closed"))?;

    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let peer = crate::chats::resolve_peer(&handles, peer_id).await?;
    let messages = crate::download::timed(
        "transcribe metadata",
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
    let known_size = messages.into_iter().flatten().next().and_then(|msg| {
        use grammers_client::{media::Media, tl};
        let Media::Document(media) = msg.media()? else { return None };
        let tl::enums::Document::Document(doc) = media.raw.document? else { return None };
        u64::try_from(doc.size).ok()
    });
    if known_size.is_some_and(|size| size > MAX_MEDIA_BYTES) {
        return Err(UiError::new("FILE_TOO_BIG", "media exceeds the 24 MiB transcription limit"));
    }
    let path_str = crate::chats::message_file(tg, Some(&handles.slot), peer_id, message_id, |_| {}).await?;
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
    }
    let path = Path::new(&path_str);
    let filename = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("audio.ogg");
    let mime = mime_for_path(path);
    let boundary = next_boundary();
    let payload = read_multipart_from_file(
        path,
        &boundary,
        filename,
        mime,
        &model,
        language.as_deref(),
    )
    .await?;
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
    }

    post_groq_multipart(tg, key, &boundary, payload).await
}

fn validate_groq_inputs<'a>(
    tg: &Telegram,
    api_key: &'a str,
    model: &str,
    language: Option<&str>,
) -> Result<&'a str, UiError> {
    if !tg.settings.network_allowed() {
        return Err(UiError::new(
            "SETTINGS_UNAVAILABLE",
            "Settings are locked; network access is blocked",
        ));
    }
    if model.chars().nth(128).is_some()
        || language.is_some_and(|s| s.chars().nth(16).is_some())
    {
        return Err(UiError::new(
            "TRANSCRIBE_FAILED",
            "Model or language is too long",
        ));
    }
    let key = api_key.trim();
    if key.is_empty() {
        return Err(UiError::new(
            "TRANSCRIBE_KEY_MISSING",
            "Groq API key is required",
        ));
    }
    if key.len() > 256 || key.chars().any(char::is_control) {
        return Err(UiError::new(
            "TRANSCRIBE_KEY_INVALID",
            "Groq API key contains invalid characters",
        ));
    }
    Ok(key)
}

fn audio_upload_meta(mime_type: &str) -> (&'static str, &'static str) {
    let base = mime_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match base.as_str() {
        "audio/ogg" | "audio/opus" => ("dictation.ogg", "audio/ogg"),
        "audio/webm" | "video/webm" => ("dictation.webm", "audio/webm"),
        "audio/mp4" | "audio/m4a" | "audio/x-m4a" => ("dictation.m4a", "audio/mp4"),
        "audio/mpeg" | "audio/mp3" => ("dictation.mp3", "audio/mpeg"),
        "audio/wav" | "audio/wave" | "audio/x-wav" => ("dictation.wav", "audio/wav"),
        "audio/flac" => ("dictation.flac", "audio/flac"),
        _ => ("dictation.webm", "audio/webm"),
    }
}

/// Transcribes a short in-memory voice dictation clip (base64) via Groq's cloud
/// Whisper API. Strictly bounded to `MAX_MEDIA_BYTES` (24 MiB). No offline model.
pub async fn transcribe_audio_bytes(
    tg: &Telegram,
    audio_b64: String,
    mime_type: String,
    api_key: String,
    model: String,
    language: Option<String>,
) -> Result<String, UiError> {
    let key = validate_groq_inputs(tg, &api_key, &model, language.as_deref())?;
    let trimmed = audio_b64.trim();
    if trimmed.is_empty() {
        return Err(UiError::new("MEDIA_EMPTY", "dictation recording is empty"));
    }
    let max_b64_len = ((MAX_MEDIA_BYTES as usize) / 3 + 2) * 4;
    if trimmed.len() > max_b64_len {
        return Err(UiError::new(
            "FILE_TOO_BIG",
            "dictation exceeds the 24 MiB transcription limit",
        ));
    }

    // Acquire concurrency permit BEFORE decoding base64 so queued callers don't
    // hold multiple 24 MiB raw audio buffers simultaneously in memory.
    let _permit = TRANSCRIBE_SEM
        .get_or_init(|| Semaphore::new(2))
        .acquire()
        .await
        .map_err(|_| UiError::new("TRANSCRIBE_FAILED", "transcription queue closed"))?;

    use base64::Engine as _;
    let raw = base64::engine::general_purpose::STANDARD
        .decode(audio_b64.trim())
        .map_err(|_| UiError::new("MEDIA_INVALID", "invalid base64 audio payload"))?;
    drop(audio_b64);
    if raw.is_empty() {
        return Err(UiError::new("MEDIA_EMPTY", "dictation recording is empty"));
    }
    if raw.len() as u64 > MAX_MEDIA_BYTES {
        return Err(UiError::new(
            "FILE_TOO_BIG",
            "dictation exceeds the 24 MiB transcription limit",
        ));
    }

    let (filename, content_type) = audio_upload_meta(&mime_type);
    let boundary = next_boundary();
    let expected_len = raw.len() as u64;
    let payload = build_multipart_from_reader(
        std::io::Cursor::new(raw),
        expected_len,
        &boundary,
        filename,
        content_type,
        &model,
        language.as_deref(),
    )
    .await?;

    post_groq_multipart(tg, key, &boundary, payload).await
}

async fn post_groq_multipart(
    tg: &Telegram,
    key: &str,
    boundary: &str,
    payload: Vec<u8>,
) -> Result<String, UiError> {
    let client =
        crate::net::http_client::client_for_url(&tg.settings, GROQ_TRANSCRIBE_URL, REQUEST_TIMEOUT)
            .await?;

    let started = std::time::Instant::now();
    let response = client
        .post(GROQ_TRANSCRIBE_URL)
        .header("Authorization", format!("Bearer {key}"))
        .header(
            "Content-Type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(payload)
        .send()
        .await
        .map_err(|err| {
            crate::net::http_client::log_http_result(
                "POST",
                GROQ_TRANSCRIBE_URL,
                started,
                None,
                false,
                &err.to_string(),
            );
            UiError::new("NETWORK", err.to_string())
        })?;

    let mut response = response;
    let status = response.status();
    crate::net::http_client::log_http_result(
        "POST",
        GROQ_TRANSCRIBE_URL,
        started,
        Some(status.as_u16()),
        status.is_success(),
        "groq whisper",
    );
    if let Some(len) = response.content_length() {
        if len > MAX_RESPONSE_BYTES as u64 {
            return Err(UiError::new(
                "TRANSCRIBE_FAILED",
                "Groq response exceeded size limit",
            ));
        }
    }
    let initial_cap = response
        .content_length()
        .unwrap_or(4096)
        .min(MAX_RESPONSE_BYTES as u64) as usize;
    let mut resp_bytes = Vec::with_capacity(initial_cap);
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|err| UiError::new("NETWORK", err.to_string()))?
    {
        if resp_bytes.len().saturating_add(chunk.len()) > MAX_RESPONSE_BYTES {
            return Err(UiError::new(
                "TRANSCRIBE_FAILED",
                "Groq response exceeded size limit",
            ));
        }
        resp_bytes.extend_from_slice(&chunk);
    }
    let capped = resp_bytes.as_slice();

    if !status.is_success() {
        let detail = serde_json::from_slice::<GroqErrorEnvelope>(capped)
            .ok()
            .and_then(|env| env.error)
            .and_then(|err| err.message)
            .unwrap_or_else(|| String::from_utf8_lossy(capped).into_owned());
        let clipped: String = detail.trim().chars().take(240).collect();
        return Err(UiError::new(
            "TRANSCRIBE_FAILED",
            format!("HTTP {}: {}", status.as_u16(), clipped),
        ));
    }

    let parsed = serde_json::from_slice::<TranscriptionResponse>(capped)
        .map_err(|_| UiError::new("TRANSCRIBE_FAILED", "Invalid Groq transcription response"))?;
    Ok(parsed.text.trim().to_owned())
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::pin::Pin;
    use std::task::{Context, Poll};

    use super::{
        MAX_MEDIA_BYTES, build_multipart_body, build_multipart_from_reader, mime_for_path,
        next_boundary, read_multipart_from_file,
    };

    struct RepeatReader {
        byte: u8,
        remaining: u64,
    }

    impl tokio::io::AsyncRead for RepeatReader {
        fn poll_read(
            mut self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
            buf: &mut tokio::io::ReadBuf<'_>,
        ) -> Poll<std::io::Result<()>> {
            if self.remaining == 0 || buf.remaining() == 0 {
                return Poll::Ready(Ok(()));
            }
            let n = (self.remaining as usize).min(buf.remaining());
            buf.initialize_unfilled_to(n)[..n].fill(self.byte);
            buf.advance(n);
            self.remaining -= n as u64;
            Poll::Ready(Ok(()))
        }
    }

    #[test]
    fn multipart_body_follows_rfc_2046_with_crlf_and_boundaries() {
        let boundary = "----TestBoundary123";
        let audio = b"OggS\x00\x02binary-payload";
        let encoded = build_multipart_body(
            boundary,
            "voice\"1\r\n.ogg",
            "audio/ogg",
            audio,
            "whisper-large-v3-turbo",
            Some("ru"),
        );

        let text = String::from_utf8_lossy(&encoded);
        assert!(text.starts_with("------TestBoundary123\r\n"));
        assert!(text.contains(
            "Content-Disposition: form-data; name=\"file\"; filename=\"voice1.ogg\"\r\n"
        ));
        assert!(text.contains("Content-Type: audio/ogg\r\n\r\n"));
        assert!(text.contains(
            "------TestBoundary123\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\nwhisper-large-v3-turbo\r\n"
        ));
        assert!(text.contains(
            "------TestBoundary123\r\nContent-Disposition: form-data; name=\"language\"\r\n\r\nru\r\n"
        ));
        assert!(text.contains(
            "------TestBoundary123\r\nContent-Disposition: form-data; name=\"response_format\"\r\n\r\njson\r\n"
        ));
        assert!(text.ends_with("------TestBoundary123--\r\n"));
        assert!(encoded.windows(audio.len()).any(|w| w == audio));
    }

    #[test]
    fn multipart_omits_blank_language_and_uses_default_model() {
        let encoded = build_multipart_body("B", "clip.mp4", "video/mp4", b"abc", "  ", Some("  "));
        let text = String::from_utf8_lossy(&encoded);
        assert!(!text.contains("name=\"language\""));
        assert!(text.contains("whisper-large-v3-turbo"));
        assert!(text.contains("filename=\"clip.mp4\""));
    }

    #[test]
    fn mime_mapping_and_boundary_prefix() {
        assert_eq!(mime_for_path(Path::new("note.ogg")), "audio/ogg");
        assert_eq!(mime_for_path(Path::new("track.MP3")), "audio/mpeg");
        assert_eq!(mime_for_path(Path::new("clip.mp4")), "video/mp4");
        assert_eq!(
            mime_for_path(Path::new("unknown.bin")),
            "application/octet-stream"
        );
        let b1 = next_boundary();
        let b2 = next_boundary();
        assert!(b1.starts_with("project_alpha-groq-"));
        assert_ne!(b1, b2);
    }

    #[tokio::test]
    async fn read_multipart_from_file_matches_rfc_2046_and_rejects_empty() {
        let dir = std::env::temp_dir();
        let pid = std::process::id();
        let audio_path = dir.join(format!("project_alpha-transcribe-test-{pid}.mp3"));
        let empty_path = dir.join(format!("project_alpha-transcribe-empty-{pid}.ogg"));

        let audio = b"ID3\x04\x00\x01\x02sample-mp3-payload";
        tokio::fs::write(&audio_path, audio).await.unwrap();
        tokio::fs::write(&empty_path, b"").await.unwrap();

        let boundary = next_boundary();
        let streamed = read_multipart_from_file(
            &audio_path,
            &boundary,
            "voice.mp3",
            mime_for_path(&audio_path),
            "whisper-large-v3-turbo",
            Some("en"),
        )
        .await
        .unwrap();
        let expected = build_multipart_body(
            &boundary,
            "voice.mp3",
            "audio/mpeg",
            audio,
            "whisper-large-v3-turbo",
            Some("en"),
        );
        assert_eq!(streamed, expected);

        let empty_err = read_multipart_from_file(
            &empty_path,
            &boundary,
            "empty.ogg",
            "audio/ogg",
            "whisper-large-v3-turbo",
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(empty_err.code, "MEDIA_EMPTY");

        let _ = tokio::fs::remove_file(&audio_path).await;
        let _ = tokio::fs::remove_file(&empty_path).await;
    }

    #[tokio::test]
    async fn reader_rejects_media_changed_during_read() {
        for len in [3, 5] {
            let result = build_multipart_from_reader(
                RepeatReader { byte: 0, remaining: len },
                4,
                "boundary",
                "voice.ogg",
                "audio/ogg",
                "model",
                None,
            ).await;
            assert_eq!(result.unwrap_err().code, "MEDIA_CHANGED");
        }
    }

    #[tokio::test]
    async fn reader_rejects_growth_past_max_media_bytes() {
        let reader = RepeatReader {
            byte: 0x55,
            remaining: MAX_MEDIA_BYTES + 1024,
        };
        let err = build_multipart_from_reader(
            reader,
            1024,
            "project_alpha-groq-test",
            "growing.ogg",
            "audio/ogg",
            "whisper-large-v3-turbo",
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "FILE_TOO_BIG");

        let meta_err = build_multipart_from_reader(
            RepeatReader {
                byte: 0,
                remaining: 0,
            },
            MAX_MEDIA_BYTES + 1,
            "project_alpha-groq-test",
            "huge.ogg",
            "audio/ogg",
            "whisper-large-v3-turbo",
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(meta_err.code, "FILE_TOO_BIG");
    }

    #[test]
    fn audio_upload_meta_normalizes_mime_and_strips_codec_params() {
        use super::audio_upload_meta;
        assert_eq!(audio_upload_meta("audio/ogg; codecs=opus"), ("dictation.ogg", "audio/ogg"));
        assert_eq!(audio_upload_meta("AUDIO/WEBM;codecs=opus"), ("dictation.webm", "audio/webm"));
        assert_eq!(audio_upload_meta("audio/x-m4a"), ("dictation.m4a", "audio/mp4"));
        assert_eq!(audio_upload_meta("audio/mpeg"), ("dictation.mp3", "audio/mpeg"));
        assert_eq!(audio_upload_meta("audio/wav"), ("dictation.wav", "audio/wav"));
        assert_eq!(audio_upload_meta("audio/flac"), ("dictation.flac", "audio/flac"));
        assert_eq!(audio_upload_meta("application/octet-stream"), ("dictation.webm", "audio/webm"));
    }
}
