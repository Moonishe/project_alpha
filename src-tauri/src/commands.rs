//! IPC surface: thin wrappers, all logic lives in the modules they call.
//!
//! The API hash never travels back to the frontend; `save_keys` is the only
//! command that carries it, and only inbound.

use tauri::Manager;
use tauri::State;
use tauri::ipc::Channel;

use crate::actions;
use crate::chats::{
    self, BirthdayEntry, DialogPage, GroupMemberRow, MessageDetailsExport, MessageTechnicalDetails,
    PeerInfo, PinnedSummary, SessionDeviceInfo,
};
use crate::cleaner::{self, CleanerProgress};
use crate::error::UiError;
use crate::local_channels::{
    self, AddLocalChannelResult, ChannelStatus, RefreshLocalChannelsResult,
};
use crate::notify_window::{self, CustomNotificationSnapshot};
use crate::plugins::{PluginInstallInput, PluginRecord, PluginRegistrySnapshot, PluginStore};
use crate::round_inspect::{self, RoundVideoReport};
use crate::round_window::{self, RoundWindowCommand, RoundWindowSession};
use crate::scam_registry::{self, ScamRegistry, ScamRegistryMatch, ScamRegistryStatus};
use crate::settings::AppSettings;
use crate::store::chats::{
    ApproxActivity, DialogRow, LocalChannelRow, LocalMessagePin, MessageRow, Presence, QuotePreview,
};
use crate::tg::{AccountInfo, Telegram, UiState};
use crate::transcribe;
use crate::updates::UiEventEnvelope;

type Reply = Result<UiState, UiError>;

fn ensure_main_window_label(label: &str) -> Result<(), UiError> {
    if label == "main" {
        Ok(())
    } else {
        Err(UiError::new(
            "FORBIDDEN_WINDOW",
            "command not allowed from this window",
        ))
    }
}

pub(crate) fn ensure_main_window(window: &tauri::Window) -> Result<(), UiError> {
    ensure_main_window_label(window.label())
}

/// The accounts on disk with per-account unread; the drawer's list.
#[tauri::command]
pub async fn accounts_list(
    window: tauri::Window,
    tg: State<'_, Telegram>,
) -> Result<Vec<AccountInfo>, UiError> {
    ensure_main_window(&window)?;
    Ok(tg.accounts_list_async().await)
}

/// Makes `slot` the account every existing command addresses.
#[tauri::command]
pub async fn accounts_switch(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
) -> Reply {
    ensure_main_window(&window)?;
    tg.accounts_switch(&slot).await
}

/// Starts adding an account: a pending login slot and the login screens.
#[tauri::command]
pub async fn accounts_add(window: tauri::Window, tg: State<'_, Telegram>) -> Reply {
    ensure_main_window(&window)?;
    tg.accounts_add().await
}

/// Reports whether an `accounts_add` flow is active and cancellable.
#[tauri::command]
pub async fn accounts_adding(
    window: tauri::Window,
    tg: State<'_, Telegram>,
) -> Result<bool, UiError> {
    ensure_main_window(&window)?;
    Ok(tg.accounts_adding().await)
}

/// Abandons the pending login and returns to the active account.
#[tauri::command]
pub async fn accounts_cancel_add(window: tauri::Window, tg: State<'_, Telegram>) -> Reply {
    ensure_main_window(&window)?;
    tg.accounts_cancel_add().await
}

/// Signs `slot` out of the server and erases its local data.
#[tauri::command]
pub async fn accounts_logout(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
) -> Reply {
    ensure_main_window(&window)?;
    tg.accounts_logout(&slot).await
}

#[tauri::command]
pub async fn get_state(window: tauri::Window, tg: State<'_, Telegram>) -> Reply {
    ensure_main_window(&window)?;
    tg.state().await
}

#[tauri::command]
pub async fn save_keys(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    api_id: i32,
    api_hash: String,
) -> Reply {
    ensure_main_window(&window)?;
    tg.save_keys(api_id, &api_hash).await
}

#[tauri::command]
pub async fn clear_keys(window: tauri::Window, tg: State<'_, Telegram>) -> Reply {
    ensure_main_window(&window)?;
    tg.clear_keys().await
}

#[tauri::command]
pub async fn request_code(window: tauri::Window, tg: State<'_, Telegram>, phone: String) -> Reply {
    ensure_main_window(&window)?;
    tg.request_code(&phone).await
}

#[tauri::command]
pub async fn submit_code(window: tauri::Window, tg: State<'_, Telegram>, code: String) -> Reply {
    ensure_main_window(&window)?;
    tg.submit_code(&code).await
}

#[tauri::command]
pub async fn submit_password(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    password: String,
) -> Reply {
    ensure_main_window(&window)?;
    tg.submit_password(&password).await
}

#[tauri::command]
pub async fn back_to_phone(window: tauri::Window, tg: State<'_, Telegram>) -> Reply {
    ensure_main_window(&window)?;
    tg.back_to_phone().await
}

/// Back to the QR flow from the phone form.
#[tauri::command]
pub async fn login_qr(window: tauri::Window, tg: State<'_, Telegram>) -> Reply {
    ensure_main_window(&window)?;
    tg.login_qr().await
}

/// Replaces the QR code on screen with a fresh token.
#[tauri::command]
pub async fn qr_refresh(window: tauri::Window, tg: State<'_, Telegram>) -> Reply {
    ensure_main_window(&window)?;
    tg.qr_refresh().await
}

/// Whether the QR was scanned yet (the window polls while it shows one).
#[tauri::command]
pub async fn check_qr(window: tauri::Window, tg: State<'_, Telegram>) -> Reply {
    ensure_main_window(&window)?;
    tg.check_qr().await
}

#[tauri::command]
pub async fn sign_out(window: tauri::Window, tg: State<'_, Telegram>) -> Reply {
    ensure_main_window(&window)?;
    tg.sign_out().await
}

#[tauri::command]
pub async fn cached_dialogs(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    offset: Option<usize>,
    limit: Option<usize>,
    peer_ids: Option<Vec<i64>>,
) -> Result<Vec<DialogRow>, UiError> {
    ensure_main_window(&window)?;
    chats::cached_dialogs(&tg, slot.as_deref(), offset, limit, peer_ids).await
}

#[tauri::command]
pub async fn search_cached_dialogs(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<DialogRow>, UiError> {
    ensure_main_window(&window)?;
    chats::search_cached_dialogs(&tg, slot.as_deref(), &query, limit).await
}

#[tauri::command]
pub async fn load_dialogs(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    reset: bool,
) -> Result<DialogPage, UiError> {
    ensure_main_window(&window)?;
    let page = chats::load_dialogs(&tg, slot.as_deref(), reset).await?;
    if tg.settings.snapshot().auto_mute_new_chats {
        tg.settings.wake_auto_mute();
    }
    Ok(page)
}

#[tauri::command]
pub async fn cached_history(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    before_id: Option<i32>,
    limit: usize,
    topic_id: Option<i32>,
) -> Result<Vec<MessageRow>, UiError> {
    ensure_main_window(&window)?;
    chats::cached_history(&tg, slot.as_deref(), peer_id, before_id, limit, topic_id).await
}

#[tauri::command]
pub async fn chat_activity(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    peer_id: i64,
    filters: Option<crate::chat_activity::ActivityFilters>,
) -> Result<Vec<crate::chat_activity::ChatActivityDay>, UiError> {
    ensure_main_window(&window)?;
    crate::chat_activity::load(&tg, &slot, peer_id, filters).await
}

#[tauri::command]
pub async fn warm_chat_preview(window: tauri::Window, tg: State<'_, Telegram>, slot: String, peer_id: i64) -> Result<(), UiError> {
    ensure_main_window(&window)?;
    tg.warm_chat_preview(&slot, peer_id).await
}

#[tauri::command]
pub async fn preload_message_thumb(window: tauri::Window, tg: State<'_, Telegram>, slot: String, peer_id: i64, message_id: i32, request_id: String) -> Result<String, UiError> {
    ensure_main_window(&window)?;
    tg.preload_message_thumb(&slot, peer_id, message_id, &request_id).await
}

#[tauri::command]
pub fn cancel_thumb_preload(window: tauri::Window, tg: State<'_, Telegram>, slot: String, request_id: String) -> Result<(), UiError> {
    ensure_main_window(&window)?;
    tg.cancel_thumb_preload(&slot, &request_id)
}

#[tauri::command]
pub async fn quote_previews(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    ids: Vec<i32>,
) -> Result<Vec<QuotePreview>, UiError> {
    ensure_main_window(&window)?;
    chats::quote_previews(&tg, slot.as_deref(), peer_id, ids).await
}

#[tauri::command]
pub async fn history(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    before_id: Option<i32>,
    limit: usize,
) -> Result<chats::HistoryPage, UiError> {
    ensure_main_window(&window)?;
    chats::history(&tg, slot.as_deref(), peer_id, before_id, limit).await
}

#[tauri::command]
pub async fn prefetch_history(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    peer_id: i64,
    limit: Option<usize>,
) -> Result<(), UiError> {
    ensure_main_window(&window)?;
    chats::prefetch_history(&tg, &slot, peer_id, limit.unwrap_or(50)).await
}

#[tauri::command]
pub async fn messages_around(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
    limit: usize,
    offset_date: Option<i32>,
) -> Result<Vec<MessageRow>, UiError> {
    ensure_main_window(&window)?;
    chats::messages_around(
        &tg,
        slot.as_deref(),
        peer_id,
        message_id,
        limit,
        offset_date,
    )
    .await
}

#[tauri::command]
pub async fn send_message(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    text: String,
    reply_to: Option<i32>,
    silent: Option<bool>,
    schedule_date: Option<i32>,
    topic_id: Option<i32>,
    plain: Option<bool>,
    link_preview: Option<crate::link_preview::LinkPreviewOptions>,
) -> Result<MessageRow, UiError> {
    ensure_main_window(&window)?;
    chats::send_message_with_preview(
        &tg,
        slot.as_deref(),
        peer_id,
        &text,
        reply_to,
        silent.unwrap_or(false),
        schedule_date,
        topic_id,
        plain.unwrap_or(false),
        link_preview,
    )
    .await
}

#[tauri::command]
pub fn supported_voice_mime_types(window: tauri::Window) -> Result<Vec<String>, UiError> {
    ensure_main_window(&window)?;
    Ok(crate::voice::supported_voice_mime_types())
}

type Done = Result<(), UiError>;

/// Sends Telegram's native rich Markdown format with a plain fallback.
#[tauri::command]
pub async fn send_rich_message(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    markdown: String,
    reply_to: Option<i32>,
    topic_id: Option<i32>,
) -> Result<MessageRow, UiError> {
    ensure_main_window(&window)?;
    chats::send_rich_message(&tg, slot.as_deref(), peer_id, &markdown, reply_to, topic_id).await
}

#[tauri::command]
pub(crate) async fn load_rich_message(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    peer_id: i64,
    message_id: i32,
) -> Result<crate::rich_message::RichMessage, UiError> {
    ensure_main_window(&window)?;
    chats::load_rich_message(&tg, &slot, peer_id, message_id).await
}

/// Sends a file whose bytes are the raw request body; the details travel in
/// headers (names URL-encoded), so no base64 copy of the file is ever made.
#[tauri::command]
pub async fn send_file(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    request: tauri::ipc::Request<'_>,
) -> Result<MessageRow, UiError> {
    ensure_main_window(&window)?;
    let header = |name: &str| {
        request
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
            .map(decode_header)
            .unwrap_or_default()
    };
    let file = actions::OutgoingFile {
        peer_id: header("x-peer")
            .parse()
            .map_err(|_| UiError::new("BAD_REQUEST", "peer"))?,
        name: header("x-name"),
        caption: header("x-caption"),
        reply_to: parse_optional_header(&header("x-reply-to"), "invalid reply id")?,
        topic_id: parse_topic_header(&header("x-topic-id"))?,
        as_photo: header("x-as-photo") == "1",
        spoiler: header("x-spoiler") == "1",
        token: header("x-token"),
        video: actions::parse_video(&header("x-video")),
        silent: header("x-silent") == "1",
        schedule_date: parse_optional_header(&header("x-schedule-date"), "invalid schedule date")?,
    };
    let slot = header("x-slot");
    let token = file.token.clone();
    if header("x-staged") == "1" {
        let generation = header("x-generation")
            .parse::<u64>()
            .map_err(|_| UiError::new("BAD_REQUEST", "missing upload generation"))?;
        if tg.lifecycle_gen(&slot) != generation {
            return Err(UiError::new("ACCOUNT_GONE", "account lifecycle changed before sending staged media"));
        }
        // Chunk-staged: the bytes are on disk; upload_stream reads them back in
        // chunks, so a large file never sits whole in memory.
        let path = actions::staging_path_for_generation(&slot, &token, generation)?;
        let size = tokio::fs::metadata(&path).await?.len();
        let result = actions::send_file_staged(&tg, &slot, file, &path, size, generation).await;
        if result.is_ok() {
            actions::discard_staged_for_generation(&slot, &token, generation).await;
        }
        result
    } else {
        let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
            return Err(UiError::new("BAD_REQUEST", "expected file bytes"));
        };
        actions::raw_body_within_cap(bytes)?;
        actions::send_file(&tg, &slot, file, bytes).await
    }
}

/// Sends a voice recording whose bytes are the raw request body; the chat and
/// the replied-to message travel in headers, as with `send_file`.
#[tauri::command]
pub async fn send_voice(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    request: tauri::ipc::Request<'_>,
) -> Result<MessageRow, UiError> {
    ensure_main_window(&window)?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(UiError::new("BAD_REQUEST", "expected recording bytes"));
    };
    // A 10-minute recording is far below this; the cap only stops an arbitrary
    // body from being copied into memory as "voice".
    const VOICE_BODY_CAP: usize = 32 * 1024 * 1024;
    if bytes.len() > VOICE_BODY_CAP {
        return Err(UiError::new("RAW_BODY_TOO_BIG", "recording is too big"));
    }
    let header = |name: &str| {
        request
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
            .map(decode_header)
            .unwrap_or_default()
    };
    let peer: i64 = header("x-peer")
        .parse()
        .map_err(|_| UiError::new("BAD_REQUEST", "peer"))?;
    let reply_to = parse_optional_header(&header("x-reply-to"), "invalid reply id")?;
    let slot = header("x-slot");
    actions::send_voice(
        &tg,
        &slot,
        peer,
        reply_to,
        bytes,
        parse_topic_header(&header("x-topic-id"))?,
    )
    .await
}

fn parse_optional_header<T: std::str::FromStr>(
    value: &str,
    error: &'static str,
) -> Result<Option<T>, UiError> {
    if value.is_empty() {
        return Ok(None);
    }
    value
        .parse()
        .map(Some)
        .map_err(|_| UiError::new("BAD_REQUEST", error))
}

fn parse_topic_header(value: &str) -> Result<Option<i32>, UiError> {
    parse_optional_header(value, "invalid topic id")
}

/// Uploads one file of an album; `send_album` sends them together.
#[tauri::command]
pub async fn upload_file(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    request: tauri::ipc::Request<'_>,
) -> Done {
    ensure_main_window(&window)?;
    let header = |name: &str| {
        request
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
            .map(decode_header)
            .unwrap_or_default()
    };
    let slot = header("x-slot");
    let name = header("x-name");
    let token = header("x-token");
    if header("x-staged") == "1" {
        let generation = header("x-generation")
            .parse::<u64>()
            .map_err(|_| UiError::new("BAD_REQUEST", "missing upload generation"))?;
        if tg.lifecycle_gen(&slot) != generation {
            return Err(UiError::new("ACCOUNT_GONE", "account lifecycle changed before sending staged media"));
        }
        let path = actions::staging_path_for_generation(&slot, &token, generation)?;
        let size = tokio::fs::metadata(&path).await?.len();
        let result = actions::upload_file_staged(&tg, &slot, &name, &token, &path, size, generation).await;
        if result.is_ok() {
            actions::discard_staged_for_generation(&slot, &token, generation).await;
        }
        result
    } else {
        let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
            return Err(UiError::new("BAD_REQUEST", "expected file bytes"));
        };
        actions::raw_body_within_cap(bytes)?;
        actions::upload_file(&tg, &slot, &name, &token, bytes).await
    }
}

/// Receives one chunk of a staged upload and appends it to a temp file, so a
/// large file crosses IPC in bounded pieces instead of one whole-file body.
#[tauri::command]
pub async fn stage_file(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    request: tauri::ipc::Request<'_>,
) -> Result<u64, UiError> {
    ensure_main_window(&window)?;
    let header = |name: &str| {
        request
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
            .map(decode_header)
            .unwrap_or_default()
    };
    let slot = header("x-slot");
    let offset: u64 = header("x-offset")
        .parse()
        .map_err(|_| UiError::new("BAD_REQUEST", "offset"))?;
    let generation = header("x-generation")
        .parse::<u64>()
        .map_err(|_| UiError::new("BAD_REQUEST", "missing upload generation"))?;
    if offset == 0 {
        // The frontend captures this before reading or staging any chunks.
        // Check it against the connected account so a delayed first chunk
        // cannot bind itself to a replacement login in the same slot.
        let handles = tg.connected_handles(&slot).await?;
        if handles.generation != generation {
            return Err(UiError::new("ACCOUNT_GONE", "account lifecycle changed before staging media"));
        }
    }
    if tg.lifecycle_gen(&slot) != generation {
        return Err(UiError::new("ACCOUNT_GONE", "account lifecycle changed while staging media"));
    }
    let token = header("x-token");
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(UiError::new("BAD_REQUEST", "expected chunk bytes"));
    };
    // The window stages 1 MiB pieces; the shared fallback cap keeps a caller
    // from appending an arbitrary body in one call.
    actions::raw_body_within_cap(bytes)?;
    // The append is blocking disk I/O; keep it off the async workers.
    let bytes = bytes.to_vec();
    let result = tauri::async_runtime::spawn_blocking(move || {
        actions::stage_chunk_for_generation(&slot, &token, &bytes, offset, generation)
    })
    .await
    .map_err(UiError::internal)??;
    if offset == 0 { Ok(generation) } else { Ok(result) }
}

/// Best-effort cleanup for a staged upload whose frontend staging operation
/// failed before it could be handed to a send or queue command. The exact
/// generation is part of the path, so a late cleanup cannot touch a newer
/// login's staged bytes.
#[tauri::command]
pub async fn discard_staged_file(
    window: tauri::Window,
    slot: String,
    token: String,
    generation: u64,
) -> Done {
    ensure_main_window(&window)?;
    actions::discard_staged_for_generation(&slot, &token, generation).await;
    Ok(())
}

/// Captures the active backend lifecycle before the frontend starts staging a
/// file, so a delayed first chunk cannot attach itself to a later login.
#[tauri::command]
pub async fn staging_generation(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
) -> Result<u64, UiError> {
    ensure_main_window(&window)?;
    let handles = tg.connected_handles(&slot).await?;
    tg.ensure_send_current(&handles)?;
    Ok(handles.generation)
}

#[tauri::command]
pub async fn send_album(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    generation: u64,
    peer_id: i64,
    items: Vec<actions::AlbumItem>,
    caption: String,
    reply_to: Option<i32>,
    topic_id: Option<i32>,
) -> Result<Vec<MessageRow>, UiError> {
    ensure_main_window(&window)?;
    if tg.lifecycle_gen(&slot) != generation {
        return Err(UiError::new("ACCOUNT_GONE", "account lifecycle changed before sending the album"));
    }
    actions::send_album(&tg, &slot, generation, peer_id, items, &caption, reply_to, topic_id).await
}

/// Undoes JavaScript's `encodeURIComponent` (headers must stay ASCII).
fn decode_header(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok();
            if let Some(byte) = hex.and_then(|hex| u8::from_str_radix(hex, 16).ok()) {
                out.push(byte);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::{contact_last_seen_from, decode_header};

    #[test]
    fn headers_decode_like_encode_uri_component() {
        assert_eq!(
            decode_header("%D0%A4%D0%BE%D1%82%D0%BE%20.jpg"),
            "Фото .jpg"
        );
        assert_eq!(decode_header("plain"), "plain");
        assert_eq!(decode_header("50%"), "50%");
        assert_eq!(decode_header("%zz"), "%zz");
    }

    #[test]
    fn last_seen_sql_errors_are_not_masked_as_missing() {
        let db = crate::store::open(":memory:").unwrap();
        db.lock()
            .unwrap()
            .execute_batch("DROP TABLE last_seen")
            .unwrap();

        let result = contact_last_seen_from(&db, 7);

        assert!(result.is_err(), "a storage failure cannot become Ok(None)");
    }

    #[test]
    fn validate_external_url_scheme_allows_safe_and_rejects_unsafe() {
        for ok in [
            "https://example.com/path?x=1",
            "http://localhost:8080/test",
            "https://[::1]:8080/test",
            "  HTTPS://Example.COM/Case  ",
            "mailto:user@example.com",
            "tel:+15551234567",
            "tg://resolve?domain=project_alpha",
        ] {
            assert!(
                super::validate_external_url_scheme(ok).is_ok(),
                "expected allowed url: {ok}"
            );
        }

        let too_long = format!("https://example.com/{}", "a".repeat(8192));
        for bad in [
            "",
            "   ",
            "javascript:alert(1)",
            "JAVASCRIPT:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "file:///C:/Windows/win.ini",
            "vbscript:msgbox(1)",
            "cmd:calc",
            "https://example.com/\nfoo",
            "https://example.com/\0foo",
            "https://example.com/with space",
            "https://example.com/\"quote\"",
            "https://example.com/back\\slash",
            "https://example.com/<tag>",
            "https:///",
            "https:///C:/Windows/System32/cmd.exe",
            "https://   ",
            "https://.",
            "https://..",
            "https://user@",
            "https://:8080/test",
            "https:",
            "mailto:",
            too_long.as_str(),
        ] {
            let err = super::validate_external_url_scheme(bad).expect_err(bad);
            assert_eq!(err.code, "LINK_REJECTED", "unexpected code for {bad}");
        }
    }

    #[test]
    fn ensure_main_window_label_allows_only_main() {
        assert!(super::ensure_main_window_label("main").is_ok());
        for other in ["round-pip", "MAIN", "", "main2", "settings"] {
            let err = super::ensure_main_window_label(other).expect_err(other);
            assert_eq!(err.code, "FORBIDDEN_WINDOW");
        }
    }

    #[test]
    fn redact_settings_hides_masked_and_corrupt_slots_and_preserves_public() {
        use crate::security::SecurityStore;
        use crate::settings::{AccountPrivacyProfile, AppSettings};

        let dir = std::env::temp_dir().join(format!(
            "project_alpha-cmd-redact-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let security = SecurityStore::new(dir.clone());
        security.set_pin(None, "2468").unwrap();
        security
            .set_hidden_config(vec!["secret-slot".into()], None, 60, true, false)
            .unwrap();
        security.lock_hidden();

        let mut base = AppSettings::default();
        base.account_privacy
            .insert("secret-slot".into(), AccountPrivacyProfile::default());
        base.account_privacy
            .insert("public-slot".into(), AccountPrivacyProfile::default());
        base.auto_translate_chats_by_slot
            .insert("secret-slot".into(), vec![100]);
        base.auto_translate_chats_by_slot
            .insert("public-slot".into(), vec![200]);
        base.spoiler_chats_by_slot
            .insert("secret-slot".into(), vec![300]);
        base.spoiler_chats_by_slot
            .insert("public-slot".into(), vec![400]);

        // Masked: secret-slot stripped, public-slot preserved.
        let masked = super::redact_settings_with_security(&security, base.clone());
        assert!(!masked.account_privacy.contains_key("secret-slot"));
        assert!(masked.account_privacy.contains_key("public-slot"));
        assert!(
            !masked
                .auto_translate_chats_by_slot
                .contains_key("secret-slot")
        );
        assert!(
            masked
                .auto_translate_chats_by_slot
                .contains_key("public-slot")
        );
        assert!(!masked.spoiler_chats_by_slot.contains_key("secret-slot"));
        assert!(masked.spoiler_chats_by_slot.contains_key("public-slot"));

        // Unlocked: both slots visible.
        security.verify_pin("2468").unwrap();
        let revealed = super::redact_settings_with_security(&security, base.clone());
        assert!(revealed.account_privacy.contains_key("secret-slot"));
        assert!(
            revealed
                .auto_translate_chats_by_slot
                .contains_key("secret-slot")
        );
        assert!(revealed.spoiler_chats_by_slot.contains_key("secret-slot"));

        // Corrupt security.json fails closed: all per-slot entries stripped.
        std::fs::write(dir.join("security.json"), b"{not-json").unwrap();
        let corrupt_store = SecurityStore::new(dir.clone());
        let fail_closed = super::redact_settings_with_security(&corrupt_store, base);
        assert!(fail_closed.account_privacy.is_empty());
        assert!(fail_closed.auto_translate_chats_by_slot.is_empty());
        assert!(fail_closed.spoiler_chats_by_slot.is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// Unread for the title bar, tray and taskbar. The window's list is the
/// real-time truth for ITS (active) account; the tray shows every account,
/// so the other slots' counters are added from the cache (live handles /
/// light opens, no quick_check). The backend's own recompute (`on_unread`)
/// covers tray-only mode, when no window is attached to send its total.
#[tauri::command]
pub async fn set_unread(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    unread: u32,
    expected_slot: Option<String>,
) -> Done {
    ensure_main_window(&window)?;
    tg.publish_window_unread(unread, expected_slot.as_deref())
        .await;
    Ok(())
}

/// Returns the OS app theme preference (`"light"` or `"dark"`), independent of the
/// forced-dark WebView2 window chrome in `tauri.conf.json`.
#[tauri::command]
pub fn get_system_theme(window: tauri::Window) -> Result<&'static str, UiError> {
    ensure_main_window(&window)?;
    #[cfg(windows)]
    {
        Ok(
            if crate::windows_shell::windows_apps_use_light_theme() == Some(true) {
                "light"
            } else {
                "dark"
            },
        )
    }
    #[cfg(not(windows))]
    {
        Ok("dark")
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemLocale {
    pub languages: Vec<String>,
    pub source: &'static str,
}

/// Returns the user's preferred OS UI language tags (BCP-47) in priority order,
/// independent of WebView2's `navigator.language`.
#[tauri::command]
pub fn get_system_locale(window: tauri::Window) -> Result<SystemLocale, UiError> {
    ensure_main_window(&window)?;
    #[cfg(windows)]
    {
        let (languages, source) = crate::windows_shell::windows_system_locale();
        Ok(SystemLocale { languages, source })
    }
    #[cfg(not(windows))]
    {
        Ok(SystemLocale {
            languages: Vec::new(),
            source: "unavailable",
        })
    }
}

#[tauri::command]
pub async fn set_desktop_appearance(
    window: tauri::Window,
    app: tauri::AppHandle,
    accent: String,
    light: bool,
    icon: String,
    tint: Option<String>,
    gradient: Option<[String; 2]>,
) -> Done {
    ensure_main_window(&window)?;
    let appearance =
        parse_desktop_appearance(&accent, light, &icon, tint.as_deref(), gradient.as_ref())?;
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || crate::tray::set_appearance(&app, appearance))
            .await
            .map_err(|error| UiError::internal(error.to_string()))?
    }
    #[cfg(not(windows))]
    {
        let _ = (app, appearance);
        Ok(())
    }
}

fn parse_desktop_appearance(
    accent: &str,
    light: bool,
    icon: &str,
    tint: Option<&str>,
    gradient: Option<&[String; 2]>,
) -> Result<crate::tray_badge::Appearance, UiError> {
    crate::tray_badge::Appearance::parse(accent, light, icon)
        .and_then(|appearance| appearance.with_tint(tint, gradient))
        .ok_or_else(|| UiError::new("BAD_REQUEST", "invalid desktop appearance"))
}

#[tauri::command]
pub async fn render_tray_preview(
    window: tauri::Window,
    accent: String,
    light: bool,
    icon: String,
    tint: Option<String>,
    gradient: Option<[String; 2]>,
) -> Result<tauri::ipc::Response, UiError> {
    ensure_main_window(&window)?;
    let appearance =
        parse_desktop_appearance(&accent, light, &icon, tint.as_deref(), gradient.as_ref())?;
    let pixels = tokio::task::spawn_blocking(move || -> Vec<u8> {
        [0, 9, 11]
            .into_iter()
            .flat_map(|unread| {
                crate::tray_badge::tray_pixels(
                    unread,
                    crate::tray_badge::PulseFrame::Idle,
                    appearance,
                )
            })
            .collect()
    })
    .await
    .map_err(UiError::internal)?;
    Ok(tauri::ipc::Response::new(pixels))
}

/// The chat (and optional forum topic) open in the window, so its messages do not ring (#041).
#[tauri::command]
pub async fn set_active_chat(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    peer_id: Option<i64>,
    topic_id: Option<i32>,
    secondary_peer_id: Option<i64>,
    expected_slot: Option<String>,
) -> Done {
    ensure_main_window(&window)?;
    let view = crate::updates::ActiveView::new(peer_id, topic_id).with_secondary(secondary_peer_id);
    if let Some(slot) = tg
        .set_active_chat_async(view, expected_slot.as_deref())
        .await
    {
        if let Some(pid) = view.peer_id {
            crate::windows_notify::clear_chat(&slot, pid, view.topic_id);
        }
        if let Some(pid) = view.secondary_peer_id {
            crate::windows_notify::clear_chat(&slot, pid, None);
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn contacts(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
) -> Result<Vec<actions::Contact>, UiError> {
    ensure_main_window(&window)?;
    actions::contacts(&tg, slot.as_deref()).await
}

#[tauri::command]
pub async fn resolve_username(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    username: String,
) -> Result<actions::FoundChat, UiError> {
    ensure_main_window(&window)?;
    actions::resolve_username(&tg, slot.as_deref(), &username).await
}

#[tauri::command]
pub fn release_search_cursor(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    peer_id: Option<i64>,
    query: String,
    filter: Option<String>,
    cursor: String,
) -> Done {
    ensure_main_window(&window)?;
    actions::release_search_cursor(&tg, &slot, peer_id, &query, filter.as_deref(), &cursor);
    Ok(())
}

#[tauri::command]
pub async fn search_chat(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    query: String,
    cursor: Option<String>,
) -> Result<actions::SearchChatPage, UiError> {
    ensure_main_window(&window)?;
    actions::search_chat_page(&tg, slot.as_deref(), peer_id, &query, 50, cursor.as_deref()).await
}

#[tauri::command]
pub async fn search_global(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    query: String,
    filter: Option<String>,
    cursor: Option<String>,
) -> Result<actions::SearchGlobalPage, UiError> {
    ensure_main_window(&window)?;
    actions::search_global_page(&tg, slot.as_deref(), &query, 30, filter.as_deref(), cursor.as_deref()).await
}

#[tauri::command]
pub async fn search_people(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    query: String,
) -> Result<Vec<actions::FoundChat>, UiError> {
    ensure_main_window(&window)?;
    // Telegram contacts.Search accepts at most 100 results per request; this
    // command exposes that full single response to picker and global search.
    actions::search_people(&tg, slot.as_deref(), &query, 100).await
}

#[tauri::command]
pub async fn cache_size(window: tauri::Window, app: tauri::AppHandle) -> Result<u64, UiError> {
    ensure_main_window(&window)?;
    // The tree is resolved under the manager lock (async), the walk itself
    // runs on the blocking pool — never on Tauri's main thread.
    Ok(app.state::<Telegram>().cache_size().await)
}

#[tauri::command]
pub async fn cache_breakdown(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
) -> Result<crate::media_cache::CacheBreakdown, UiError> {
    ensure_main_window(&window)?;
    tg.cache_breakdown(slot.as_deref()).await
}

#[tauri::command]
pub async fn clear_cache_categories(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    categories: Vec<crate::media_cache::CacheCategory>,
) -> Result<crate::media_cache::CacheBreakdown, UiError> {
    ensure_main_window(&window)?;
    tg.clear_cache_categories(slot.as_deref(), categories).await
}

#[tauri::command]
pub async fn clear_cache(
    window: tauri::Window,
    app: tauri::AppHandle,
    slot: Option<String>,
) -> Result<u64, UiError> {
    ensure_main_window(&window)?;
    let tg = app.state::<Telegram>();
    if let Some(target) = slot.as_deref() {
        if tg.security.is_slot_hidden_now(target) {
            return Err(UiError::new("ACCOUNT_HIDDEN", "аккаунт скрыт"));
        }
    }
    // Deleting thousands of cached files is slow disk IO; the method keeps
    // it on the blocking pool and returns the fresh size.
    tg.clear_cache(slot.as_deref()).await
}

#[tauri::command]
pub async fn evict_message_media_cache(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    peer_id: i64,
    message_id: i32,
    album: bool,
) -> Result<crate::media_cache::MediaCacheEviction, UiError> {
    ensure_main_window(&window)?;
    tg.evict_message_media_cache(&slot, peer_id, message_id, album)
        .await
}

#[tauri::command]
pub async fn folders(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    self_id: i64,
) -> Result<Vec<chats::Folder>, UiError> {
    ensure_main_window(&window)?;
    chats::folders(&tg, slot.as_deref(), self_id).await
}

#[tauri::command]
pub async fn prepare_folder_membership(
    window: tauri::Window, tg: State<'_, Telegram>, slot: String, self_id: i64,
    input: crate::folder_membership::FolderMembershipInput,
) -> Result<crate::folder_membership::FolderMembershipPreview, UiError> {
    ensure_main_window(&window)?;
    crate::folder_membership::prepare(&tg, &slot, self_id, input).await
}

#[tauri::command]
pub async fn apply_folder_membership(
    window: tauri::Window, tg: State<'_, Telegram>, slot: String, token: String,
    confirm_exclusions: bool,
) -> Result<crate::folder_membership::FolderMembershipResult, UiError> {
    ensure_main_window(&window)?;
    crate::folder_membership::execute(&tg, &slot, &token, confirm_exclusions).await
}

#[tauri::command]
pub async fn undo_folder_membership(
    window: tauri::Window, tg: State<'_, Telegram>, slot: String, token: String,
) -> Result<crate::folder_membership::FolderMembershipResult, UiError> {
    ensure_main_window(&window)?;
    crate::folder_membership::undo(&tg, &slot, &token).await
}

/// Creates or updates a chat folder and returns the refreshed folder list.
#[tauri::command]
pub async fn save_folder(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    self_id: i64,
    input: actions::SaveFolderInput,
) -> Result<Vec<chats::Folder>, UiError> {
    ensure_main_window(&window)?;
    actions::save_folder(&tg, slot.as_deref(), self_id, input).await
}

/// Deletes a chat folder and returns the refreshed folder list.
#[tauri::command]
pub async fn delete_folder(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    self_id: i64,
    folder_id: i32,
) -> Result<Vec<chats::Folder>, UiError> {
    ensure_main_window(&window)?;
    actions::delete_folder(&tg, slot.as_deref(), self_id, folder_id).await
}

/// Reorders chat folders and returns the refreshed folder list.
#[tauri::command]
pub async fn reorder_folders(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    self_id: i64,
    order: Vec<i32>,
) -> Result<Vec<chats::Folder>, UiError> {
    ensure_main_window(&window)?;
    actions::reorder_folders(&tg, slot.as_deref(), self_id, order).await
}

#[tauri::command]
pub async fn set_typing(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    topic_id: Option<i32>,
) -> Done {
    ensure_main_window(&window)?;
    actions::set_typing(&tg, slot.as_deref(), peer_id, topic_id).await
}

/// Adds or removes this chat's ghost-mode exception for read receipts.
#[tauri::command]
pub async fn ghost_exception(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    on: bool,
) -> Result<(), UiError> {
    ensure_main_window(&window)?;
    actions::toggle_ghost_exception(&tg, slot.as_deref(), peer_id, on).await
}

/// Lists all chats with a ghost-mode exception (read receipts allowed).
#[tauri::command]
pub async fn ghost_exceptions(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
) -> Result<Vec<i64>, UiError> {
    ensure_main_window(&window)?;
    let handles = actions::handles_for_action(&tg, slot.as_deref()).await?;
    chats::with_db_async(&handles.db, |conn| {
        let mut stmt = conn.prepare("SELECT peer_id FROM ghost_exceptions")?;
        let ids = stmt
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<Vec<i64>>>()?;
        Ok(ids)
    })
    .await
}

/// Adds or removes this chat's ghost-mode exception for typing notices.
#[tauri::command]
pub async fn ghost_typing_exception(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    on: bool,
) -> Result<(), UiError> {
    ensure_main_window(&window)?;
    actions::toggle_ghost_typing_exception(&tg, slot.as_deref(), peer_id, on).await
}

/// Lists all chats with a ghost-typing exception (typing notices allowed).
#[tauri::command]
pub async fn ghost_typing_exceptions(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
) -> Result<Vec<i64>, UiError> {
    ensure_main_window(&window)?;
    let handles = actions::handles_for_action(&tg, slot.as_deref()).await?;
    chats::with_db_async(&handles.db, |conn| {
        let mut stmt = conn.prepare("SELECT peer_id FROM ghost_typing_exceptions")?;
        let ids = stmt
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<Vec<i64>>>()?;
        Ok(ids)
    })
    .await
}

#[tauri::command]
pub async fn pin_dialog(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    pinned: bool,
) -> Done {
    ensure_main_window(&window)?;
    actions::pin_dialog(&tg, slot.as_deref(), peer_id, pinned).await
}

#[tauri::command]
pub async fn mark_unread(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    unread: bool,
) -> Done {
    ensure_main_window(&window)?;
    actions::mark_unread(&tg, slot.as_deref(), peer_id, unread).await
}

#[tauri::command]
pub async fn dialog_archive_state(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    peer_id: i64,
) -> Result<bool, UiError> {
    ensure_main_window(&window)?;
    actions::dialog_archive_state(&tg, &slot, peer_id).await
}

#[tauri::command]
pub async fn archive_dialog(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    archived: bool,
) -> Done {
    ensure_main_window(&window)?;
    actions::archive(&tg, slot.as_deref(), peer_id, archived).await
}

#[tauri::command]
pub async fn clear_history(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    queue: State<'_, crate::outbox::Queue>,
    slot: Option<String>,
    peer_id: i64,
) -> Done {
    ensure_main_window(&window)?;
    actions::clear_history_with_outbox(&tg, Some(&queue), slot.as_deref(), peer_id).await
}

#[tauri::command]
pub async fn delete_chat(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    queue: State<'_, crate::outbox::Queue>,
    slot: Option<String>,
    peer_id: i64,
    revoke: Option<bool>,
) -> Done {
    ensure_main_window(&window)?;
    actions::delete_chat_with_outbox(&tg, Some(&queue), slot.as_deref(), peer_id, revoke).await
}

#[tauri::command]
pub async fn react(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
    emoji: String,
    topic_id: Option<i32>,
) -> Done {
    ensure_main_window(&window)?;
    actions::react(&tg, slot.as_deref(), peer_id, message_id, &emoji, topic_id).await
}

#[tauri::command]
pub async fn allowed_reactions(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
) -> Result<Option<Vec<String>>, UiError> {
    ensure_main_window(&window)?;
    actions::allowed_reactions(&tg, slot.as_deref(), peer_id).await
}

#[tauri::command]
pub async fn message_reactions_list(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
    offset: Option<String>,
) -> Result<chats::MessageReactionsPage, UiError> {
    ensure_main_window(&window)?;
    chats::message_reactions_list(&tg, slot.as_deref(), peer_id, message_id, offset).await
}

#[tauri::command]
pub async fn message_read_at(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i64,
) -> Result<Option<i64>, UiError> {
    ensure_main_window(&window)?;
    let handles = crate::actions::handles_for_action(&tg, slot.as_deref()).await?;
    let db = std::sync::Arc::clone(&handles.db);
    tauri::async_runtime::spawn_blocking(move || {
        let conn = db.lock().unwrap_or_else(|e| e.into_inner());
        crate::store::chats::message_read_at(&conn, peer_id, message_id).map_err(UiError::from)
    })
    .await
    .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn message_read_participants(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
) -> Result<Vec<chats::ReadParticipant>, UiError> {
    ensure_main_window(&window)?;
    chats::message_read_participants(&tg, slot.as_deref(), peer_id, message_id).await
}

#[tauri::command]
pub async fn get_discussion_message(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
) -> Result<chats::DiscussionInfo, UiError> {
    ensure_main_window(&window)?;
    chats::get_discussion_message(&tg, slot.as_deref(), peer_id, message_id).await
}

#[tauri::command]
pub async fn get_replies(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    msg_id: i32,
    offset_id: Option<i32>,
    limit: i32,
) -> Result<chats::RepliesPage, UiError> {
    ensure_main_window(&window)?;
    chats::get_replies(&tg, slot.as_deref(), peer_id, msg_id, offset_id, limit).await
}

#[tauri::command]
pub async fn edit_message(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
    text: String,
    link_preview: Option<crate::link_preview::LinkPreviewOptions>,
) -> Result<crate::actions::EditedText, UiError> {
    ensure_main_window(&window)?;
    actions::edit_message_with_preview(&tg, slot.as_deref(), peer_id, message_id, &text, link_preview).await
}

#[tauri::command]
pub async fn edit_message_media(
    window: tauri::Window, tg: State<'_, Telegram>, slot: String, peer_id: i64, message_id: i32,
    token: String, name: String, as_file: bool, spoiler: bool, caption: String, video: String,
    link_preview: Option<crate::link_preview::LinkPreviewOptions>, generation: u64,
) -> Result<Option<MessageRow>, UiError> {
    ensure_main_window(&window)?;
    if tg.lifecycle_gen(&slot) != generation {
        return Err(UiError::new("ACCOUNT_GONE", "account lifecycle changed before editing staged media"));
    }
    // A token can name only this account's bounded IPC staging file. Arbitrary
    // caller-supplied filesystem paths never reach the uploader.
    actions::staging_path_for_generation(&slot, &token, generation)?;
    let file = actions::OutgoingFile { peer_id, name, caption, reply_to: None, topic_id: None,
        as_photo: !as_file, spoiler, token: token.clone(), video: actions::parse_video(&video), silent: false, schedule_date: None };
    let result = actions::edit_message_media(&tg, &slot, message_id, file, link_preview, generation).await;
    actions::discard_staged_for_generation(&slot, &token, generation).await;
    result
}

#[tauri::command]
pub async fn delete_messages(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    ids: Vec<i32>,
    for_everyone: bool,
    keep_locally: Option<bool>,
) -> Done {
    ensure_main_window(&window)?;
    actions::delete_messages(
        &tg,
        slot.as_deref(),
        peer_id,
        &ids,
        for_everyone,
        keep_locally,
    )
    .await
}

#[tauri::command]
pub async fn pin_message(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
    pinned: bool,
) -> Done {
    ensure_main_window(&window)?;
    actions::pin_message(&tg, slot.as_deref(), peer_id, message_id, pinned).await
}

#[tauri::command]
pub async fn forward_messages(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    from_peer_id: i64,
    ids: Vec<i32>,
    to_peer_id: i64,
    drop_author: bool,
    drop_caption: Option<bool>,
    topic_id: Option<i32>,
) -> Result<crate::actions::ForwardResult, UiError> {
    ensure_main_window(&window)?;
    Box::pin(actions::forward(
        &tg,
        slot.as_deref(),
        from_peer_id,
        &ids,
        to_peer_id,
        drop_author,
        drop_caption.unwrap_or(false),
        topic_id,
    ))
    .await
}

#[tauri::command]
pub async fn cross_account_forward(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    from_slot: Option<String>,
    from_peer_id: i64,
    ids: Vec<i32>,
    to_slot: String,
    to_peer_id: i64,
    drop_author: bool,
    topic_id: Option<i32>,
) -> Result<crate::actions::ForwardResult, UiError> {
    ensure_main_window(&window)?;
    Box::pin(actions::cross_account_forward(
        &tg,
        from_slot.as_deref(),
        from_peer_id,
        &ids,
        &to_slot,
        to_peer_id,
        drop_author,
        topic_id,
    ))
    .await
}

#[tauri::command]
pub async fn send_video_as_round(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    source_peer_id: i64,
    source_message_id: i32,
    reply_to: Option<i32>,
    silent: Option<bool>,
    topic_id: Option<i32>,
) -> Result<MessageRow, UiError> {
    ensure_main_window(&window)?;
    actions::send_video_as_round(
        &tg,
        slot.as_deref(),
        peer_id,
        source_peer_id,
        source_message_id,
        reply_to,
        silent.unwrap_or(false),
        topic_id,
    )
    .await
}

#[tauri::command]
pub async fn mark_read(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
) -> Result<(), UiError> {
    ensure_main_window(&window)?;
    let resolved_slot = match slot {
        Some(s) if !s.is_empty() => s,
        _ => tg.active_slot_name().await,
    };
    let slot_ref = (!resolved_slot.is_empty()).then_some(resolved_slot.as_str());
    let max_read_id = chats::mark_read_with_watermark(&tg, slot_ref, peer_id).await?;
    if let (Some(s), Some(max_id)) = (slot_ref, max_read_id) {
        if max_id > 0 {
            crate::windows_notify::clear_chat_up_to(s, peer_id, None, max_id);
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn message_image(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
) -> Result<String, UiError> {
    ensure_main_window(&window)?;
    chats::message_image(&tg, slot.as_deref(), peer_id, message_id).await
}

#[tauri::command]
pub async fn custom_emoji(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    id: String,
) -> Result<String, UiError> {
    ensure_main_window(&window)?;
    chats::custom_emoji(&tg, slot.as_deref(), &id).await
}

#[tauri::command]
pub async fn avatar(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    photo_id: String,
) -> Result<String, UiError> {
    ensure_main_window(&window)?;
    chats::avatar(&tg, slot.as_deref(), peer_id, &photo_id).await
}

#[tauri::command]
pub async fn message_file(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
    auto: Option<bool>,
    on_progress: Channel<u64>,
) -> Result<String, UiError> {
    ensure_main_window(&window)?;
    chats::message_file_with_mode(
        &tg,
        slot.as_deref(),
        peer_id,
        message_id,
        auto.unwrap_or(false),
        Some(on_progress.id()),
        |bytes| {
            let _ = on_progress.send(bytes);
        },
    )
    .await
}

/// Cancels the in-flight viewer download of one file (closed viewer, switched
/// file). Returns whether a download was actually running; a miss is fine —
/// the file may already be cached or finished. The per-chunk timeout remains
/// the safety net for callers that never send this.
#[tauri::command]
pub async fn cancel_download(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
    channel_id: Option<u32>,
) -> Result<bool, UiError> {
    ensure_main_window(&window)?;
    let slot = match slot {
        Some(slot) => slot,
        None => tg.active_slot_name().await,
    };
    Ok(match channel_id {
        Some(id) => tg.cancel_file_viewer(&slot, peer_id, message_id, id),
        None => tg.cancel_download(&slot, peer_id, message_id),
    })
}

#[tauri::command]
pub async fn deleted_media_path(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
) -> Result<String, UiError> {
    ensure_main_window(&window)?;
    chats::deleted_media_path(&tg, slot.as_deref(), peer_id, message_id).await
}

fn media_export_folders(app: &tauri::AppHandle, view_once: bool) -> chats::ExportFolders {
    chats::ExportFolders {
        downloads: app.path().download_dir().ok(),
        documents: app.path().document_dir().ok(),
        view_once,
    }
}

pub const MAX_LOCAL_PDF_BYTES: usize = 25 * 1024 * 1024;

pub(crate) fn validate_local_pdf_bytes(bytes: &[u8]) -> Result<(), UiError> {
    if bytes.len() > MAX_LOCAL_PDF_BYTES {
        return Err(UiError::new(
            "PDF_TOO_LARGE",
            "PDF слишком большой для локального просмотра (максимум 25 МБ)",
        ));
    }
    let probe_len = bytes.len().min(1024);
    let has_header = bytes[..probe_len]
        .windows(5)
        .any(|window| window == b"%PDF-");
    if !has_header {
        return Err(UiError::new(
            "PDF_INVALID",
            "Файл не является корректным PDF (отсутствует заголовок %PDF-)",
        ));
    }
    Ok(())
}

pub(crate) fn read_bounded_pdf_file(path: &std::path::Path) -> Result<Vec<u8>, UiError> {
    use std::io::Read;
    let file = std::fs::File::open(path).map_err(|_| {
        UiError::new("PDF_NOT_FOUND", "Локальный файл PDF недоступен")
    })?;
    let meta = file.metadata().map_err(|_| {
        UiError::new("PDF_READ_FAILED", "Не удалось прочитать метаданные PDF")
    })?;
    if !meta.is_file() {
        return Err(UiError::new("PDF_INVALID", "Объект PDF не является файлом"));
    }
    if meta.len() > MAX_LOCAL_PDF_BYTES as u64 {
        return Err(UiError::new(
            "PDF_TOO_LARGE",
            "PDF слишком большой для локального просмотра (максимум 25 МБ)",
        ));
    }
    let mut bytes = Vec::with_capacity(meta.len().min(MAX_LOCAL_PDF_BYTES as u64) as usize);
    file.take(MAX_LOCAL_PDF_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| UiError::new("PDF_READ_FAILED", "Не удалось прочитать локальный PDF"))?;
    validate_local_pdf_bytes(&bytes)?;
    Ok(bytes)
}

pub(crate) fn resolve_validated_pdf_slot(slot: Option<&str>) -> Result<String, UiError> {
    let raw = slot.unwrap_or("").trim();
    crate::tg::validate_slot(raw).map_err(|_| {
        UiError::new("INVALID_SLOT", "Некорректный идентификатор аккаунта")
    })?;
    Ok(raw.to_owned())
}

/// Strictly fetches/reads a Telegram PDF attachment identified only by
/// `(slot, peer_id, message_id)` — never accepts an arbitrary filesystem path.
#[tauri::command]
pub async fn read_local_pdf_bytes(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
    cancel_token: Option<String>,
) -> Result<Vec<u8>, UiError> {
    ensure_main_window(&window)?;
    let cancel_handle = cancel_token
        .as_deref()
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .map(chats::register_save_cancel);
    let _cancel_guard = chats::SaveCancelGuard::new(cancel_token.as_deref());
    let validated_slot = resolve_validated_pdf_slot(slot.as_deref())?;
    let cached_path = chats::download_pdf_bounded(
        &tg,
        Some(&validated_slot),
        peer_id,
        message_id,
        MAX_LOCAL_PDF_BYTES as u64,
        cancel_handle.as_ref(),
    )
    .await?;
    if let Some(cancel) = cancel_handle.as_ref() {
        cancel.check()?;
    }
    let path = std::path::PathBuf::from(cached_path);
    let bytes = tokio::task::spawn_blocking(move || read_bounded_pdf_file(&path))
        .await
        .map_err(UiError::internal)??;
    if let Some(cancel) = cancel_handle {
        if !cancel.complete() {
            return Err(crate::download::cancelled_error());
        }
    }
    Ok(bytes)
}

/// Saves the attachment to Downloads or Documents/project_alpha and returns its path.
#[tauri::command]
pub async fn save_file(
    window: tauri::Window,
    app: tauri::AppHandle,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
    cancel_token: Option<String>,
) -> Result<String, UiError> {
    ensure_main_window(&window)?;
    chats::save_file_cancellable(
        &tg,
        slot.as_deref(),
        peer_id,
        message_id,
        media_export_folders(&app, false),
        cancel_token.as_deref(),
    )
    .await
}

#[tauri::command]
pub async fn cancel_save_file(
    window: tauri::Window,
    cancel_token: String,
) -> Result<bool, UiError> {
    ensure_main_window(&window)?;
    Ok(chats::cancel_save_token(&cancel_token))
}

#[tauri::command]
pub async fn save_rich_document(
    window: tauri::Window,
    app: tauri::AppHandle,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
    document_id: String,
) -> Result<String, UiError> {
    ensure_main_window(&window)?;
    let id = document_id
        .parse::<i64>()
        .map_err(|_| UiError::new("RICH_DOCUMENT_ID", "Некорректный ID документа"))?;
    chats::save_rich_document(
        &tg,
        slot.as_deref(),
        peer_id,
        message_id,
        id,
        media_export_folders(&app, false),
    )
    .await
}

/// Saves a self-destructing (View-Once / TTL) attachment into `Downloads/project_alpha/View Once`.
/// Strictly gated on `save_ttl` being enabled.
#[tauri::command]
pub async fn save_ttl_to_downloads(
    window: tauri::Window,
    app: tauri::AppHandle,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
) -> Result<String, UiError> {
    ensure_main_window(&window)?;
    let handles = crate::actions::handles_for_action(&tg, slot.as_deref()).await?;
    if !tg.settings.privacy_for(&handles.slot).save_ttl {
        return Err(UiError::new(
            "MEDIA_EPHEMERAL",
            "сохранение исчезающих медиа отключено в настройках приватности",
        ));
    }
    chats::save_file(
        &tg,
        Some(&handles.slot),
        peer_id,
        message_id,
        media_export_folders(&app, true),
    )
    .await
}

#[tauri::command]
pub async fn shared_media(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    kind: String,
    before_id: Option<i32>,
    limit: usize,
) -> Result<Vec<MessageRow>, UiError> {
    ensure_main_window(&window)?;
    chats::shared_media(&tg, slot.as_deref(), peer_id, &kind, before_id, limit).await
}

#[tauri::command]
pub async fn pinned_summary(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
) -> Result<PinnedSummary, UiError> {
    ensure_main_window(&window)?;
    chats::pinned_summary(&tg, slot.as_deref(), peer_id).await
}

#[tauri::command]
pub async fn set_muted(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    muted: bool,
) -> Result<(), UiError> {
    ensure_main_window(&window)?;
    chats::set_muted(&tg, slot.as_deref(), peer_id, muted).await
}

#[tauri::command]
pub async fn peer_presence(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
) -> Result<Option<Presence>, UiError> {
    ensure_main_window(&window)?;
    chats::peer_presence(&tg, slot.as_deref(), peer_id).await
}

#[tauri::command]
pub async fn peer_media_counts(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
) -> Result<Vec<chats::MediaCount>, UiError> {
    ensure_main_window(&window)?;
    chats::peer_media_counts(&tg, slot.as_deref(), peer_id).await
}

#[tauri::command]
pub async fn peer_info(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    profile_media: State<'_, crate::profile_media::ProfileMedia>,
    slot: Option<String>,
    peer_id: i64,
) -> Result<PeerInfo, UiError> {
    ensure_main_window(&window)?;
    chats::peer_info(&tg, &profile_media, slot.as_deref(), peer_id).await
}

/// Points the live event stream at this window. Called once per page load.
/// Every account's sink writes its tagged batches into the one channel.
#[tauri::command]
pub async fn subscribe(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    on_event: Channel<Vec<UiEventEnvelope>>,
) -> Result<(), UiError> {
    ensure_main_window(&window)?;
    tg.attach_ui(on_event).await;
    Ok(())
}

// `async` keeps the process snapshot off the main (UI) thread.

fn redact_settings_with_security(
    security: &crate::security::SecurityStore,
    mut settings: AppSettings,
) -> AppSettings {
    match security.slot_visibility() {
        crate::security::SlotVisibility::AllVisible => {}
        crate::security::SlotVisibility::MaskAll => {
            settings.account_privacy.clear();
            settings.auto_translate_chats_by_slot.clear();
            settings.spoiler_chats_by_slot.clear();
        }
        crate::security::SlotVisibility::MaskSpecific(hidden) => {
            settings
                .account_privacy
                .retain(|slot, _| !hidden.contains(slot));
            settings
                .auto_translate_chats_by_slot
                .retain(|slot, _| !hidden.contains(slot));
            settings
                .spoiler_chats_by_slot
                .retain(|slot, _| !hidden.contains(slot));
        }
    }
    settings
}

fn redact_settings_for_ui(tg: &Telegram, mut settings: AppSettings) -> AppSettings {
    settings.has_translation_deepl_key = settings.has_translation_deepl_key
        || !settings.translation_deepl_key.trim().is_empty();
    settings.has_llm_api_keys = settings.has_llm_api_keys
        || !settings.llm_api_keys.trim().is_empty();
    settings.translation_deepl_key.clear();
    settings.llm_api_keys.clear();
    redact_settings_with_security(&tg.security, settings)
}

/// Privacy switches (ghost mode, anti-delete); all off until the user opts in.
#[tauri::command]
pub fn get_settings(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    vault: State<'_, crate::vault::SecretVault>,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    let mut settings = tg.settings.get();
    if !settings.has_translation_deepl_key {
        if let Ok(Some(v)) = vault.get(crate::settings::VAULT_DEEPL_KEY) {
            settings.has_translation_deepl_key = !v.trim().is_empty();
        }
    }
    if !settings.has_llm_api_keys {
        if let Ok(Some(v)) = vault.get(crate::settings::VAULT_LLM_KEYS) {
            settings.has_llm_api_keys = !v.trim().is_empty();
        }
    }
    Ok(redact_settings_for_ui(&tg, settings))
}

async fn restore_auto_mute_policy_snapshots(
    tg: &Telegram,
    snapshots: Vec<(String, crate::store::auto_mute::PolicySnapshot)>,
) {
    for (slot, snapshot) in snapshots {
        if let Err(err) = tg
            .with_slot_db_local_even_if_hidden(Some(&slot), move |conn| {
                crate::store::auto_mute::restore_policy(conn, snapshot)
                    .map_err(UiError::internal)
            })
            .await
        {
            tracing::warn!(error = %err.message, "failed to restore auto-mute policy after settings save failure");
        }
    }
}

#[tauri::command]
pub async fn set_setting(
    window: tauri::Window,
    app: tauri::AppHandle,
    tg: State<'_, Telegram>,
    key: String,
    value: bool,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    let is_lazy_accounts = matches!(key.as_str(), "lazyAccounts" | "lazy_accounts");
    let is_auto_mute = matches!(key.as_str(), "autoMuteNewChats" | "auto_mute_new_chats");
    let is_streamer_mode = matches!(key.as_str(), "streamerMode" | "streamer_mode");
    let is_bypass_vpn = matches!(key.as_str(), "bypassProxyOnVpn" | "bypass_proxy_on_vpn");
    let mut synced_auto_mute_slots: Vec<(String, crate::store::auto_mute::PolicySnapshot)> =
        Vec::new();
    if is_auto_mute {
        // Synchronize the per-slot policy first. The global setting is only
        // committed after every visible database accepted the new value. Keep
        // exact account-local state because sync_policy resets readiness and
        // retry state, so syncing the old boolean is not a reversible rollback.
        for slot in tg.visible_slots() {
            let snapshot = tg
                .with_slot_db_local(Some(&slot), move |conn| {
                    crate::store::auto_mute::sync_policy_with_snapshot(conn, value)
                        .map_err(UiError::internal)
                })
                .await;
            match snapshot {
                Ok(Some(snapshot)) => synced_auto_mute_slots.push((slot, snapshot)),
                Ok(None) => {}
                Err(err) => {
                    restore_auto_mute_policy_snapshots(&tg, synced_auto_mute_slots).await;
                    return Err(err);
                }
            }
        }
    }
    let settings = std::sync::Arc::clone(&tg.settings);
    let settings_result = tokio::task::spawn_blocking(move || settings.set(&key, value))
        .await
        .map_err(UiError::internal)
        .and_then(|result| result);
    let updated = match settings_result {
        Ok(updated) => updated,
        Err(err) => {
            restore_auto_mute_policy_snapshots(&tg, synced_auto_mute_slots).await;
            return Err(err);
        }
    };
    if is_bypass_vpn {
        crate::notify_vpn_watch(updated.bypass_proxy_on_vpn);
    }
    if is_lazy_accounts {
        tg.apply_lazy_accounts_setting(value).await;
    }
    if is_streamer_mode {
        crate::tray::set_streamer_mode(&app, value);
        if value {
            if let Some(state) = tauri::Manager::try_state::<round_window::RoundWindowState>(&app) {
                state.bump_lifecycle_epoch();
            }
            let app_clone = app.clone();
            let _ = app.run_on_main_thread(move || {
                let _ = crate::round_window::close_and_clear_session(&app_clone);
            });
            crate::windows_notify::clear_all_async()
                .await
                .map_err(|err| UiError::new("NOTIFICATION_CLEAR_FAILED", err))?;
        }
    }
    Ok(redact_settings_for_ui(&tg, updated))
}

#[tauri::command]
pub async fn set_download_boost(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    level: u8,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    let settings = std::sync::Arc::clone(&tg.settings);
    let updated = tokio::task::spawn_blocking(move || settings.set_download_boost(level))
        .await
        .map_err(UiError::internal)??;
    Ok(redact_settings_for_ui(&tg, updated))
}

#[tauri::command]
pub async fn set_capture_protection(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    mode: u8,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    let settings = std::sync::Arc::clone(&tg.settings);
    let updated = tokio::task::spawn_blocking(move || settings.set_capture_protection(mode))
        .await
        .map_err(UiError::internal)??;
    #[cfg(windows)]
    {
        use tauri::Manager;
        let main_win = window.clone();
        let app = window.app_handle().clone();
        let cap_mode = updated.capture_protection;
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), UiError>>();
        window
            .run_on_main_thread(move || {
                let res = (|| {
                    let hwnd = main_win
                        .hwnd()
                        .map_err(|e| UiError::internal(format!("main window hwnd: {e}")))?;
                    crate::windows_shell::set_capture_protection(hwnd, cap_mode)
                        .map_err(|e| UiError::internal(format!("SetWindowDisplayAffinity: {e}")))?;
                    if let Some(round_win) =
                        app.get_webview_window(crate::round_window::ROUND_WINDOW_LABEL)
                    {
                        if let Ok(r_hwnd) = round_win.hwnd() {
                            let _ = crate::windows_shell::set_capture_protection(r_hwnd, cap_mode);
                        }
                    }
                    crate::notify_window::update_capture_protection(&app, cap_mode);
                    Ok(())
                })();
                let _ = tx.send(res);
            })
            .map_err(UiError::internal)?;
        rx.await.map_err(UiError::internal)??;
    }
    Ok(redact_settings_for_ui(&tg, updated))
}

/// Sets the Socks5 proxy (`host:port`, `socks5://host:port` or empty to
/// clear) and reconnects every account through it right away.
#[tauri::command]
pub async fn set_proxy(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    url: String,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    let settings = tg.settings.set_proxy_url(&url)?;
    crate::net::http_client::clear_client_cache();
    crate::net::webproxy::clear_client_cache();
    crate::net::hysteria2::clear_connection_pool();
    tg.reconnect_all().await;
    Ok(redact_settings_for_ui(&tg, settings))
}

/// AyuMode spy: when the other side read our messages in this chat,
/// newest first. Local-only history, capped per peer.
#[tauri::command]
pub async fn chat_receipts(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    limit: usize,
) -> Result<Vec<crate::store::chats::ReadReceipt>, UiError> {
    ensure_main_window(&window)?;
    let handles = actions::handles_for_action(&tg, slot.as_deref()).await?;
    chats::with_db_async(&handles.db, move |conn| {
        crate::store::chats::read_receipts(conn, peer_id, limit.clamp(1, 500))
    })
    .await
}

/// AyuMode last-seen: the last recorded online status of a peer.
#[cfg(test)]
fn contact_last_seen_from(
    db: &crate::store::Db,
    peer_id: i64,
) -> Result<Option<crate::store::chats::LastSeen>, UiError> {
    chats::with_db(db, |conn| {
        crate::store::chats::last_seen_checked(conn, peer_id)
    })
}

#[tauri::command]
pub async fn contact_last_seen(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
) -> Result<Option<crate::store::chats::LastSeen>, UiError> {
    ensure_main_window(&window)?;
    let handles = actions::handles_for_action(&tg, slot.as_deref()).await?;
    chats::with_db_async(&handles.db, move |conn| {
        crate::store::chats::last_seen_checked(conn, peer_id)
    })
    .await
}

/// AyuMode edit history: the archived previous versions of a message,
/// newest first. Local-only; empty when nothing was archived.
#[tauri::command]
pub async fn message_revisions(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
) -> Result<Vec<crate::store::chats::Revision>, UiError> {
    ensure_main_window(&window)?;
    let handles = actions::handles_for_action(&tg, slot.as_deref()).await?;
    chats::with_db_async(&handles.db, move |conn| {
        crate::store::chats::load_revisions(conn, peer_id, message_id)
    })
    .await
}

/// One cached message by its primary key, DELETED rows included. A reply quote
/// whose target was paged out of the window — or was deleted by the other side
/// and kept by anti-delete — draws its text from here instead of the generic
/// «Сообщение» placeholder.
#[tauri::command]
pub async fn cached_message(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
) -> Result<Option<crate::store::chats::MessageRow>, UiError> {
    ensure_main_window(&window)?;
    let handles = actions::handles_for_action(&tg, slot.as_deref()).await?;
    chats::with_db_async(&handles.db, move |conn| {
        let mut row = crate::store::chats::get_message_checked(conn, peer_id, message_id)?;
        // A reply quote draws only the snippet: drop the fat base64 placeholder
        // before the row is serialized into the IPC payload. The message list
        // (cached_history) keeps its stripped placeholder.
        if let Some(row) = row.as_mut() {
            row.stripped = None;
        }
        Ok(row)
    })
    .await
}

/// Burns a self-destructing message (irreversible; the UI confirms first).
#[tauri::command]
pub async fn burn_ephemeral(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    peer_id: i64,
    message_id: i32,
) -> Result<Option<String>, UiError> {
    ensure_main_window(&window)?;
    chats::burn_ephemeral(&tg, &slot, peer_id, message_id).await
}

/// Votes in a poll; `options` are base64 option bytes from the payload.
#[tauri::command]
pub async fn send_vote(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    peer_id: i64,
    message_id: i32,
    options: Vec<String>,
) -> Done {
    ensure_main_window(&window)?;
    actions::send_vote(&tg, &slot, peer_id, message_id, options).await
}

#[tauri::command]
pub async fn bot_callback_answer(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
    data: String,
) -> Result<actions::BotCallbackAnswer, UiError> {
    ensure_main_window(&window)?;
    actions::bot_callback_answer(&tg, slot.as_deref(), peer_id, message_id, &data).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn send_poll(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    question: String,
    options: Vec<String>,
    anonymous: bool,
    multiple_choice: bool,
    quiz: bool,
    correct_option: Option<usize>,
    reply_to: Option<i32>,
    topic_id: Option<i32>,
) -> Result<MessageRow, UiError> {
    ensure_main_window(&window)?;
    actions::send_poll(
        &tg,
        slot.as_deref(),
        peer_id,
        question,
        options,
        anonymous,
        multiple_choice,
        quiz,
        correct_option,
        reply_to,
        topic_id,
    )
    .await
}

#[tauri::command]
pub async fn channel_feed(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    limit: Option<usize>,
    before_date: Option<i64>,
    before_id: Option<i32>,
    before_peer_id: Option<i64>,
    peer_id: Option<i64>,
    include_archived: Option<bool>,
) -> Result<Vec<crate::store::chats::FeedPost>, UiError> {
    ensure_main_window(&window)?;
    chats::channel_feed(
        &tg,
        slot.as_deref(),
        limit,
        before_date,
        before_id,
        before_peer_id,
        peer_id,
        include_archived.unwrap_or(false),
    )
    .await
}

/// Sets custom MTProto `initConnection` fingerprint strings and reconnects.
#[tauri::command]
pub async fn set_device_fingerprint(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    device_model: String,
    system_version: String,
    app_version: String,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    let updated = tg
        .set_device_fingerprint(&device_model, &system_version, &app_version)
        .await?;
    Ok(redact_settings_for_ui(&tg, updated))
}

/// Lists contact birthdays from Telegram (cached 6h in memory).
#[tauri::command]
pub async fn upcoming_birthdays(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
) -> Result<Vec<BirthdayEntry>, UiError> {
    ensure_main_window(&window)?;
    chats::upcoming_birthdays(&tg, slot.as_deref()).await
}

/// Downloads/resolves voice/video/audio media and transcribes it via Groq.
#[tauri::command]
pub async fn transcribe_media(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
    api_key: String,
    model: String,
    language: Option<String>,
) -> Result<String, UiError> {
    ensure_main_window(&window)?;
    transcribe::transcribe_media(
        &tg,
        slot.as_deref(),
        peer_id,
        message_id,
        api_key,
        model,
        language,
    )
    .await
}

/// Counts the signed-in user's own messages in `peer_id`.
#[tauri::command]
pub async fn cleaner_count_own(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
) -> Result<u32, UiError> {
    ensure_main_window(&window)?;
    cleaner::cleaner_count_own(&tg, slot.as_deref(), peer_id).await
}

/// Scans and deletes the signed-in user's own messages in `peer_id`.
#[tauri::command]
pub async fn cleaner_purge_own(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    revoke: bool,
    on_progress: Channel<CleanerProgress>,
) -> Result<CleanerProgress, UiError> {
    ensure_main_window(&window)?;
    cleaner::cleaner_purge_own(&tg, slot.as_deref(), peer_id, revoke, on_progress).await
}

/// Cancels an active `cleaner_purge_own` run.
#[tauri::command]
pub fn cleaner_cancel(window: tauri::Window, slot: Option<String>) -> Done {
    ensure_main_window(&window)?;
    cleaner::cleaner_cancel(slot.as_deref());
    Ok(())
}

/// Inspects the header/trailer of a cached round video to detect client/encoder.
#[tauri::command]
pub async fn inspect_round_video(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
) -> Result<RoundVideoReport, UiError> {
    ensure_main_window(&window)?;
    round_inspect::inspect_round_video(&tg, slot.as_deref(), peer_id, message_id)
        .await
        .map_err(|msg| UiError::new("ROUND_INSPECT_FAILED", msg))
}

#[tauri::command]
pub async fn list_local_channels(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
) -> Result<Vec<LocalChannelRow>, UiError> {
    ensure_main_window(&window)?;
    local_channels::list_local_channels(&tg, slot.as_deref()).await
}

#[tauri::command]
pub async fn add_local_channel(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    username_or_link: String,
    expected_peer_id: Option<i64>,
) -> Result<AddLocalChannelResult, UiError> {
    ensure_main_window(&window)?;
    local_channels::add_local_channel(&tg, slot.as_deref(), &username_or_link, expected_peer_id).await
}

#[tauri::command]
pub async fn remove_local_channel(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    subscription_id: String,
) -> Result<bool, UiError> {
    ensure_main_window(&window)?;
    local_channels::remove_local_channel(&tg, slot.as_deref(), peer_id, subscription_id).await
}

#[tauri::command]
pub async fn mark_local_channel_read(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    subscription_id: String,
    max_id: i32,
) -> Result<bool, UiError> {
    ensure_main_window(&window)?;
    local_channels::mark_local_channel_read(&tg, slot.as_deref(), peer_id, subscription_id, max_id).await
}

#[tauri::command]
pub async fn refresh_local_channels(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
) -> Result<RefreshLocalChannelsResult, UiError> {
    ensure_main_window(&window)?;
    local_channels::refresh_local_channels(&tg, slot.as_deref()).await
}

#[tauri::command]
pub async fn channel_status(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
) -> Result<ChannelStatus, UiError> {
    ensure_main_window(&window)?;
    local_channels::channel_status(&tg, slot.as_deref(), peer_id).await
}

#[tauri::command]
pub async fn join_channel(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
) -> Result<ChannelStatus, UiError> {
    ensure_main_window(&window)?;
    local_channels::join_channel(&tg, slot.as_deref(), peer_id).await
}

/// Approximate user activity inferred from local messages, read receipts, and last-seen.
#[tauri::command]
pub async fn user_approx_activity(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    user_id: i64,
    actionable_only: Option<bool>,
) -> Result<Option<ApproxActivity>, UiError> {
    ensure_main_window(&window)?;
    let handles = actions::handles_for_action(&tg, slot.as_deref()).await?;
    chats::with_db_async(&handles.db, move |conn| {
        if actionable_only.unwrap_or(false) {
            crate::store::chats::approximate_user_action(conn, user_id)
        } else {
            crate::store::chats::approximate_user_activity(conn, user_id)
        }
    })
    .await
}

/// Live device/app metadata for the currently active Telegram session.
#[tauri::command]
pub async fn current_session_device(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
) -> Result<SessionDeviceInfo, UiError> {
    ensure_main_window(&window)?;
    chats::current_session_device(&tg, slot.as_deref()).await
}

/// Scans members of a basic group or supergroup/channel for `@all` mentions.
#[tauri::command]
pub async fn group_members(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    limit: Option<usize>,
    verified_only: Option<bool>,
) -> Result<Vec<GroupMemberRow>, UiError> {
    ensure_main_window(&window)?;
    chats::group_members(
        &tg,
        slot.as_deref(),
        peer_id,
        limit,
        verified_only.unwrap_or(false),
    )
    .await
}

/// Returns sanitized technical metadata for JSON export strictly from the local cache.
#[tauri::command]
pub async fn message_details_export(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
) -> Result<Option<MessageDetailsExport>, UiError> {
    ensure_main_window(&window)?;
    chats::message_details_export(&tg, slot.as_deref(), peer_id, message_id).await
}

/// Returns technical metadata for a message (local cache + best-effort TL + disk header inspection).
#[tauri::command]
pub async fn message_technical_details(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
) -> Result<Option<MessageTechnicalDetails>, UiError> {
    ensure_main_window(&window)?;
    chats::message_technical_details(&tg, slot.as_deref(), peer_id, message_id).await
}

/// Lists all locally pinned messages for `peer_id`, newest pin first.
#[tauri::command]
pub async fn list_local_message_pins(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
) -> Result<Vec<LocalMessagePin>, UiError> {
    ensure_main_window(&window)?;
    tg.list_local_message_pins(slot.as_deref(), peer_id).await
}

/// Pins or unpins a single message locally in `peer_id`.
#[tauri::command]
pub async fn set_local_message_pin(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
    pinned: bool,
) -> Done {
    ensure_main_window(&window)?;
    tg.set_local_message_pin(slot.as_deref(), peer_id, message_id, pinned)
        .await
}

/// Removes all locally pinned messages for `peer_id`.
#[tauri::command]
pub async fn clear_local_message_pins(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
) -> Done {
    ensure_main_window(&window)?;
    tg.clear_local_message_pins(slot.as_deref(), peer_id).await
}

/// Reads the first 16 KB of a <=512 KB text/code file attachment cleanly.
#[tauri::command]
pub async fn read_text_preview(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
    background: Option<bool>,
) -> Result<chats::TextFilePreview, UiError> {
    ensure_main_window(&window)?;
    chats::read_text_preview(
        &tg,
        slot.as_deref(),
        peer_id,
        message_id,
        background.unwrap_or(false),
    )
    .await
}

#[tauri::command]
pub async fn sync_notification_sound(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    muted: bool,
    custom: bool,
) -> Done {
    ensure_main_window(&window)?;
    let settings = std::sync::Arc::clone(&tg.settings);
    tokio::task::spawn_blocking(move || settings.sync_notification_sound(muted, custom))
        .await
        .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn sync_custom_notifications(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    enabled: bool,
) -> Done {
    ensure_main_window(&window)?;
    let settings = std::sync::Arc::clone(&tg.settings);
    let res = tokio::task::spawn_blocking(move || settings.set_custom_notifications(enabled))
        .await
        .map_err(UiError::internal)?;
    if !enabled {
        notify_window::dismiss_all_and_hide();
    }
    res
}

fn ensure_notify_popup_window(window: &tauri::Window) -> Result<(), UiError> {
    if matches!(window.label(), "main" | notify_window::NOTIFY_WINDOW_LABEL) {
        Ok(())
    } else {
        Err(UiError::new(
            "FORBIDDEN_WINDOW",
            "command not allowed from this window",
        ))
    }
}

#[tauri::command]
pub fn notify_popup_bootstrap(
    window: tauri::Window,
) -> Result<CustomNotificationSnapshot, UiError> {
    ensure_notify_popup_window(&window)?;
    Ok(notify_window::bootstrap())
}

#[tauri::command]
pub fn notify_popup_resize(window: tauri::Window, app: tauri::AppHandle, height: f64) -> Done {
    ensure_notify_popup_window(&window)?;
    notify_window::resize(&app, height)
}

#[tauri::command]
pub fn notify_popup_focus_reply(
    window: tauri::Window,
    app: tauri::AppHandle,
    active: bool,
) -> Done {
    ensure_notify_popup_window(&window)?;
    notify_window::focus_reply(&app, active)
}

#[tauri::command]
pub async fn notify_popup_action(
    window: tauri::Window,
    app: tauri::AppHandle,
    id: String,
    action: String,
    reply_text: Option<String>,
) -> Done {
    ensure_notify_popup_window(&window)?;
    notify_window::handle_action(&app, id, action, reply_text).await
}

#[tauri::command]
pub fn notify_popup_preview(window: tauri::Window, app: tauri::AppHandle) -> Done {
    ensure_main_window(&window)?;
    notify_window::show_preview(&app)
}

/// Triggers an immediate OS notification toast (used e.g. by Keyword Radar break-mute).
#[tauri::command]
pub fn show_local_notification(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    title: String,
    body: String,
    slot: Option<String>,
    peer_id: Option<i64>,
) -> Result<(), UiError> {
    use tauri::Manager;
    ensure_main_window(&window)?;
    let app = window.app_handle();
    let Some(alert_epoch) = crate::tray::notification_epoch() else {
        return Ok(());
    };
    if tg.settings.get().streamer_mode {
        return Ok(());
    }
    if let Some(ref s) = slot {
        if tg.security.is_slot_hidden_now(s) || tg.security.should_hide_notifications(s) {
            return Ok(());
        }
    }
    let passcode_locked = app
        .try_state::<crate::vault::AppPasscodeStore>()
        .is_some_and(|store| store.is_locked());
    let is_spoiler = slot
        .as_deref()
        .zip(peer_id)
        .is_some_and(|(s, pid)| tg.settings.privacy_for(s).spoiler_chat_ids.contains(&pid));
    let (short_title, short_body) = if passcode_locked || is_spoiler {
        (
            "project_alpha".to_owned(),
            if passcode_locked {
                "Новое уведомление (приложение заблокировано)".to_owned()
            } else {
                "Новое сообщение".to_owned()
            },
        )
    } else {
        let clean_title = crate::updates::sanitize_notification_text(&title);
        let clean_body = crate::updates::sanitize_notification_text(&body);
        (
            clean_title.trim().chars().take(120).collect::<String>(),
            clean_body.trim().chars().take(240).collect::<String>(),
        )
    };
    if short_title.is_empty() && short_body.is_empty() {
        return Ok(());
    }
    crate::windows_notify::show_local(
        app,
        alert_epoch,
        crate::windows_notify::LocalNotification {
            title: short_title,
            body: short_body,
            silent: tg.settings.silence_native_sound(false),
            slot,
            peer_id,
        },
    );
    Ok(())
}

/// Validates that an external URL uses an allowed scheme (`http`, `https`,
/// `mailto`, `tel`, `tg`) and contains no whitespace, control characters,
/// quotes/backslashes/angle brackets, or empty/dot HTTP(S) hosts.
pub fn validate_external_url_scheme(raw: &str) -> Result<String, UiError> {
    const MAX_EXTERNAL_URL_CHARS: usize = 8192;
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_EXTERNAL_URL_CHARS
        || trimmed
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '"' | '\\' | '<' | '>'))
    {
        return Err(UiError::new("LINK_REJECTED", "unsafe url scheme"));
    }
    let Some((scheme, rest)) = trimmed.split_once(':') else {
        return Err(UiError::new("LINK_REJECTED", "unsafe url scheme"));
    };
    let scheme_lower = scheme.to_ascii_lowercase();
    let allowed = match scheme_lower.as_str() {
        "http" | "https" => {
            if let Some(after_slashes) = rest.strip_prefix("//") {
                let authority = after_slashes.split(['/', '?', '#']).next().unwrap_or("");
                let host_port = authority
                    .rsplit_once('@')
                    .map(|(_, hp)| hp)
                    .unwrap_or(authority);
                let host = if let Some(after_open) = host_port.strip_prefix('[') {
                    if let Some((v6, port_part)) = after_open.split_once(']') {
                        if !port_part.is_empty()
                            && !port_part.strip_prefix(':').is_some_and(|p| {
                                !p.is_empty() && p.chars().all(|c| c.is_ascii_digit())
                            })
                        {
                            ""
                        } else {
                            v6
                        }
                    } else {
                        ""
                    }
                } else if let Some((h, port)) = host_port.split_once(':') {
                    if port.is_empty() || !port.chars().all(|c| c.is_ascii_digit()) {
                        ""
                    } else {
                        h
                    }
                } else {
                    host_port
                };
                !host.is_empty() && host != "." && host != ".."
            } else {
                false
            }
        }
        "mailto" | "tel" | "tg" => !rest.is_empty(),
        _ => false,
    };
    if !allowed {
        return Err(UiError::new("LINK_REJECTED", "unsafe url scheme"));
    }
    Ok(trimmed.to_owned())
}

/// Opens an external URL after strict Rust-side scheme validation.
#[tauri::command]
pub async fn open_checked_external_url(
    window: tauri::Window,
    app: tauri::AppHandle,
    url: String,
) -> Done {
    ensure_main_window(&window)?;
    let checked = validate_external_url_scheme(&url)?;
    tokio::task::spawn_blocking(move || {
        tauri_plugin_opener::OpenerExt::opener(&app)
            .open_url(checked, None::<&str>)
            .map_err(|e| UiError::new("OPEN_URL_FAILED", e.to_string()))
    })
    .await
    .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn scam_registry_import(
    window: tauri::Window,
    app: tauri::AppHandle,
    raw_json: String,
) -> Result<ScamRegistryStatus, UiError> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || {
        app.state::<ScamRegistry>()
            .import_snapshot(&raw_json, scam_registry::current_unix_sec())
    })
    .await
    .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn scam_registry_lookup(
    window: tauri::Window,
    app: tauri::AppHandle,
    user_id: String,
) -> Result<Option<ScamRegistryMatch>, UiError> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || {
        app.state::<ScamRegistry>()
            .lookup(&user_id, scam_registry::current_unix_sec())
    })
    .await
    .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn scam_registry_status(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> Result<ScamRegistryStatus, UiError> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || {
        app.state::<ScamRegistry>()
            .status(scam_registry::current_unix_sec())
    })
    .await
    .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn scam_registry_clear(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> Result<ScamRegistryStatus, UiError> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || app.state::<ScamRegistry>().clear())
        .await
        .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn round_window_open(
    window: tauri::Window,
    app: tauri::AppHandle,
    scale: Option<u32>,
    session: Option<RoundWindowSession>,
) -> Done {
    ensure_main_window(&window)?;
    let target_scale = scale
        .or_else(|| session.as_ref().map(|s| s.scale))
        .unwrap_or(round_window::DEFAULT_SCALE);
    // Reserve before waiting or dispatching so an older delayed open cannot
    // replace a more recent PiP session. Retries reuse their original epoch.
    let open_epoch = app
        .try_state::<round_window::RoundWindowState>()
        .map(|s| s.bump_lifecycle_epoch());
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(750);
    loop {
        if let Some(state) = app.try_state::<round_window::RoundWindowState>() {
            if state.is_closing() {
                if !state.wait_until_not_closing(deadline).await {
                    return Err(UiError::new(
                        "ROUND_WINDOW_CLOSING",
                        "previous round window is still closing",
                    ));
                }
            }
        }
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), UiError>>();
        let app_handle = app.clone();
        let session_clone = session.clone();
        app.run_on_main_thread(move || {
            let res = round_window::open_or_update_for_epoch(
                &app_handle,
                open_epoch,
                target_scale,
                session_clone.as_ref(),
            );
            let _ = tx.send(res);
        })
        .map_err(UiError::internal)?;
        match rx.await.map_err(UiError::internal)? {
            Ok(()) => return Ok(()),
            Err(err)
                if err.code == "ROUND_WINDOW_CLOSING" && tokio::time::Instant::now() < deadline =>
            {
                continue;
            }
            Err(err) => return Err(err),
        }
    }
}

#[tauri::command]
pub async fn round_window_update(
    window: tauri::Window,
    app: tauri::AppHandle,
    session: Option<RoundWindowSession>,
    scale: Option<u32>,
) -> Done {
    ensure_main_window(&window)?;
    let epoch = app
        .try_state::<round_window::RoundWindowState>()
        .map(|s| s.current_lifecycle_epoch());
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), UiError>>();
    let app_handle = app.clone();
    app.run_on_main_thread(move || {
        let res = round_window::update_for_epoch(&app_handle, epoch, scale, session.as_ref());
        let _ = tx.send(res);
    })
    .map_err(UiError::internal)?;
    rx.await.map_err(UiError::internal)?
}

#[tauri::command]
pub async fn round_window_close(
    window: tauri::Window,
    app: tauri::AppHandle,
    session_id: Option<String>,
) -> Done {
    ensure_main_window(&window)?;
    if session_id.is_none() {
        if let Some(state) = app.try_state::<round_window::RoundWindowState>() {
            state.bump_lifecycle_epoch();
        }
    }
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), UiError>>();
    let app_handle = app.clone();
    app.run_on_main_thread(move || {
        let res = round_window::close_for_session_and_clear(&app_handle, session_id.as_deref());
        let _ = tx.send(res);
    })
    .map_err(UiError::internal)?;
    rx.await.map_err(UiError::internal)?
}

#[tauri::command]
pub fn round_window_command(
    window: tauri::Window,
    app: tauri::AppHandle,
    command: RoundWindowCommand,
) -> Done {
    if !matches!(window.label(), "main" | round_window::ROUND_WINDOW_LABEL) {
        return Err(UiError::new(
            "FORBIDDEN_WINDOW",
            "command not allowed from this window",
        ));
    }
    round_window::emit_command(&app, &command)
}

#[tauri::command]
pub fn round_window_session(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> Result<Option<RoundWindowSession>, UiError> {
    if !matches!(window.label(), "main" | round_window::ROUND_WINDOW_LABEL) {
        return Err(UiError::new(
            "FORBIDDEN_WINDOW",
            "command not allowed from this window",
        ));
    }
    Ok(app
        .try_state::<round_window::RoundWindowState>()
        .and_then(|s| s.latest_session()))
}

#[tauri::command]
pub async fn list_local_media_folders(
    window: tauri::Window,
    app: tauri::AppHandle,
    custom_folders: Vec<String>,
) -> Result<Vec<crate::media_picker::LocalMediaFolder>, UiError> {
    ensure_main_window(&window)?;
    crate::media_picker::list_local_media_folders(app, custom_folders).await
}

#[tauri::command]
pub async fn list_local_media(
    window: tauri::Window,
    folder_paths: Vec<String>,
    filter: String,
    limit: Option<u32>,
) -> Result<Vec<crate::media_picker::LocalMediaItem>, UiError> {
    ensure_main_window(&window)?;
    crate::media_picker::list_local_media(folder_paths, filter, limit).await
}

#[tauri::command]
pub async fn read_local_media_bytes(
    window: tauri::Window,
    path: String,
) -> Result<tauri::ipc::Response, UiError> {
    ensure_main_window(&window)?;
    crate::media_picker::read_local_media_bytes(path)
        .await
        .map(tauri::ipc::Response::new)
}

#[tauri::command]
pub async fn local_media_thumb(
    window: tauri::Window,
    app: tauri::AppHandle,
    path: String,
) -> Result<Option<String>, UiError> {
    ensure_main_window(&window)?;
    crate::media_picker::local_media_thumb(app, path).await
}

#[tauri::command]
pub async fn plugins_list(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> Result<PluginRegistrySnapshot, UiError> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || app.state::<PluginStore>().list())
        .await
        .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn plugins_install(
    window: tauri::Window,
    app: tauri::AppHandle,
    input: PluginInstallInput,
) -> Result<PluginRecord, UiError> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || app.state::<PluginStore>().install(input))
        .await
        .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn plugins_toggle(
    window: tauri::Window,
    app: tauri::AppHandle,
    id: String,
    enabled: bool,
) -> Result<PluginRecord, UiError> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || app.state::<PluginStore>().toggle(&id, enabled))
        .await
        .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn plugins_set_pinned(
    window: tauri::Window,
    app: tauri::AppHandle,
    id: String,
    pinned: bool,
) -> Result<PluginRecord, UiError> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || app.state::<PluginStore>().set_pinned(&id, pinned))
        .await
        .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn plugins_set_grants(
    window: tauri::Window,
    app: tauri::AppHandle,
    id: String,
    granted_permissions: Vec<String>,
) -> Result<PluginRecord, UiError> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || {
        app.state::<PluginStore>()
            .set_grants(&id, granted_permissions)
    })
    .await
    .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn plugins_set_setting(
    window: tauri::Window,
    app: tauri::AppHandle,
    id: String,
    key: String,
    value: serde_json::Value,
) -> Result<PluginRecord, UiError> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || app.state::<PluginStore>().set_setting(&id, &key, value))
        .await
        .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn plugins_reset_settings(
    window: tauri::Window,
    app: tauri::AppHandle,
    id: String,
) -> Result<PluginRecord, UiError> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || app.state::<PluginStore>().reset_settings(&id))
        .await
        .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn plugins_remove(
    window: tauri::Window,
    app: tauri::AppHandle,
    id: String,
) -> Result<bool, UiError> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || app.state::<PluginStore>().remove(&id))
        .await
        .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn plugins_set_safe_mode(
    window: tauri::Window,
    app: tauri::AppHandle,
    safe_mode: bool,
) -> Result<PluginRegistrySnapshot, UiError> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || app.state::<PluginStore>().set_safe_mode(safe_mode))
        .await
        .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn plugins_record_strike(
    window: tauri::Window,
    app: tauri::AppHandle,
    id: String,
    reason: String,
) -> Result<PluginRecord, UiError> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || app.state::<PluginStore>().record_strike(&id, &reason))
        .await
        .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn plugins_export_backup(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> Result<String, UiError> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || app.state::<PluginStore>().export_backup())
        .await
        .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn plugins_import_backup(
    window: tauri::Window,
    app: tauri::AppHandle,
    raw_json: String,
) -> Result<PluginRegistrySnapshot, UiError> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || app.state::<PluginStore>().import_backup(&raw_json))
        .await
        .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn net_status(
    window: tauri::Window,
    tg: State<'_, Telegram>,
) -> Result<crate::net::NetStatus, UiError> {
    ensure_main_window(&window)?;
    let _ = tg.sync_route_if_drifted().await;
    let app = tg.settings.get();
    Ok(tg.net.status(&app))
}

#[tauri::command]
pub async fn fetch_tracking_filter(
    window: tauri::Window,
    tg: State<'_, Telegram>,
) -> Result<String, UiError> {
    ensure_main_window(&window)?;
    crate::net::http_client::fetch_tracking_filter(&tg.settings).await
}

#[tauri::command]
pub async fn fetch_extera_profiles(
    window: tauri::Window,
    tg: State<'_, Telegram>,
) -> Result<String, UiError> {
    ensure_main_window(&window)?;
    crate::net::http_client::fetch_extera_profiles(&tg.settings).await
}

#[tauri::command]
pub async fn net_save_proxy(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    entry: crate::net::proxy_store::ProxyEntry,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    let updated = tg.settings.save_proxy(entry)?;
    crate::net::http_client::clear_client_cache();
    crate::net::webproxy::clear_client_cache();
    crate::net::hysteria2::clear_connection_pool();
    tg.spawn_reconnect_all();
    Ok(redact_settings_for_ui(&tg, updated))
}

#[tauri::command]
pub async fn net_delete_proxy(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    id: String,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    let updated = tg.settings.delete_proxy(&id)?;
    crate::net::http_client::clear_client_cache();
    crate::net::webproxy::clear_client_cache();
    crate::net::hysteria2::clear_connection_pool();
    tg.spawn_reconnect_all();
    Ok(redact_settings_for_ui(&tg, updated))
}

#[tauri::command]
pub async fn net_import_proxies(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    raw: String,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    let (updated, _) = tg.settings.import_proxies(&raw)?;
    crate::net::http_client::clear_client_cache();
    crate::net::webproxy::clear_client_cache();
    crate::net::hysteria2::clear_connection_pool();
    if updated.proxy_enabled {
        tg.spawn_reconnect_all();
    }
    Ok(redact_settings_for_ui(&tg, updated))
}

#[tauri::command]
pub async fn net_select_proxy(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    id: Option<String>,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    let updated = tg.settings.select_proxy(id.as_deref())?;
    crate::net::http_client::clear_client_cache();
    crate::net::webproxy::clear_client_cache();
    crate::net::hysteria2::clear_connection_pool();
    tg.spawn_reconnect_all();
    Ok(redact_settings_for_ui(&tg, updated))
}

#[tauri::command]
pub async fn net_set_proxy_enabled(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    enabled: bool,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    let updated = tg.settings.set_proxy_enabled(enabled)?;
    crate::net::http_client::clear_client_cache();
    crate::net::webproxy::clear_client_cache();
    crate::net::hysteria2::clear_connection_pool();
    tg.spawn_reconnect_all();
    Ok(redact_settings_for_ui(&tg, updated))
}

#[tauri::command]
pub fn net_proxy_health(
    window: tauri::Window,
    tg: State<'_, Telegram>,
) -> Result<Option<crate::net::proxy_health::ProxyHealth>, UiError> {
    ensure_main_window(&window)?;
    Ok(tg.net.proxy_health.current(&tg))
}

#[tauri::command]
pub async fn net_check_active_proxy(
    window: tauri::Window,
    tg: State<'_, Telegram>,
) -> Result<crate::net::proxy_health::ProxyHealth, UiError> {
    ensure_main_window(&window)?;
    tg.net.proxy_health.check_now(window.app_handle()).await
}

#[tauri::command]
pub async fn net_check_proxy(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    id: String,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    if !tg.settings.network_allowed() {
        return Err(UiError::new("SETTINGS_UNAVAILABLE", "network access is disabled while settings are unavailable"));
    }
    tg.net.proxy_health.reset();
    let snap = tg.settings.get();
    let entry = snap
        .proxies
        .iter()
        .find(|p| p.id == id)
        .cloned()
        .ok_or_else(|| UiError::new("PROXY_UNKNOWN", "proxy entry not found"))?;
    let (ping, ts) = crate::net::ping::check_proxy(
        &entry,
        snap.doh_provider,
        &snap.custom_doh_url,
        snap.ip_strategy,
        &snap.tg_ws_proxy_dc_map,
    )
    .await;
    let updated = tg.settings.update_proxy_pings(&[(id, ping, ts)])?;
    Ok(redact_settings_for_ui(&tg, updated))
}

#[tauri::command]
pub async fn net_check_all_proxies(
    window: tauri::Window,
    tg: State<'_, Telegram>,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    if !tg.settings.network_allowed() {
        return Err(UiError::new("SETTINGS_UNAVAILABLE", "network access is disabled while settings are unavailable"));
    }
    tg.net.proxy_health.reset();
    let snap = tg.settings.get();
    let results = crate::net::ping::check_all(
        snap.proxies,
        snap.doh_provider,
        snap.custom_doh_url,
        snap.ip_strategy,
        snap.tg_ws_proxy_dc_map,
    )
    .await;
    let updated = tg.settings.update_proxy_pings(&results)?;
    Ok(redact_settings_for_ui(&tg, updated))
}

#[tauri::command]
pub async fn net_check_tg_ws_proxy(
    window: tauri::Window,
    tg: State<'_, Telegram>,
) -> Result<Option<i32>, UiError> {
    ensure_main_window(&window)?;
    if !tg.settings.network_allowed() {
        return Err(UiError::new("SETTINGS_UNAVAILABLE", "network access is disabled while settings are unavailable"));
    }
    tg.net.proxy_health.reset();
    let snap = tg.settings.get();
    let home_dc = tg.active_home_dc().await;
    Ok(crate::net::ping::check_tg_ws_proxy_for_home_dc(
        home_dc,
        snap.doh_provider,
        &snap.custom_doh_url,
        snap.ip_strategy,
        &snap.tg_ws_proxy_dc_map,
    )
    .await)
}

#[tauri::command]
pub async fn net_rotate_proxy(
    window: tauri::Window,
    tg: State<'_, Telegram>,
) -> Result<Option<crate::settings::AppSettings>, UiError> {
    ensure_main_window(&window)?;
    crate::net::http_client::clear_client_cache();
    crate::net::webproxy::clear_client_cache();
    crate::net::hysteria2::clear_connection_pool();
    let updated = tg.maybe_rotate_proxy(true).await?;
    Ok(updated.map(|s| redact_settings_for_ui(&tg, s)))
}

#[tauri::command]
pub async fn net_set_tg_ws_proxy(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    enabled: bool,
    dc_map: String,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    let updated = tg.settings.set_tg_ws_proxy(enabled, &dc_map)?;
    crate::net::tg_ws_proxy::clear_dc_cooldown();
    crate::net::doh::clear_cache();
    crate::net::http_client::clear_client_cache();
    crate::net::webproxy::clear_client_cache();
    crate::net::hysteria2::clear_connection_pool();
    tg.spawn_reconnect_all();
    Ok(redact_settings_for_ui(&tg, updated))
}

#[tauri::command]
pub async fn net_set_advanced(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    doh_provider: u8,
    custom_doh_url: String,
    ip_strategy: u8,
    bypass_proxy_on_vpn: bool,
    proxy_rotation_enabled: bool,
    proxy_rotation_timeout_sec: u16,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    let updated = tg.settings.set_net_advanced(
        doh_provider,
        &custom_doh_url,
        ip_strategy,
        bypass_proxy_on_vpn,
        proxy_rotation_enabled,
        proxy_rotation_timeout_sec,
    )?;
    crate::notify_vpn_watch(updated.bypass_proxy_on_vpn);
    crate::net::tg_ws_proxy::clear_dc_cooldown();
    crate::net::doh::clear_cache();
    crate::net::http_client::clear_client_cache();
    crate::net::webproxy::clear_client_cache();
    crate::net::hysteria2::clear_connection_pool();
    tg.spawn_reconnect_all();
    Ok(redact_settings_for_ui(&tg, updated))
}

#[tauri::command]
pub async fn net_logs_list(
    window: tauri::Window,
    limit: Option<usize>,
    query: Option<String>,
) -> Result<Vec<crate::net_log::NetLogEntry>, UiError> {
    ensure_main_window(&window)?;
    Ok(crate::net_log::NetLog::global().list(limit.unwrap_or(200), query.as_deref()))
}

#[tauri::command]
pub async fn net_logs_clear(window: tauri::Window) -> Result<(), UiError> {
    ensure_main_window(&window)?;
    crate::net_log::NetLog::global().clear();
    Ok(())
}

#[tauri::command]
pub async fn net_save_subscription(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    subscription: crate::net::subscription::ProxySubscription,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    let updated = tg.settings.save_subscription(subscription)?;
    Ok(redact_settings_for_ui(&tg, updated))
}

#[tauri::command]
pub async fn net_delete_subscription(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    id: String,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    let updated = tg.settings.delete_subscription(&id)?;
    crate::net::http_client::clear_client_cache();
    crate::net::webproxy::clear_client_cache();
    crate::net::hysteria2::clear_connection_pool();
    tg.spawn_reconnect_all();
    Ok(redact_settings_for_ui(&tg, updated))
}

#[tauri::command]
pub async fn net_refresh_subscription(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    id: String,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    let updated = tg.refresh_subscription_by_id(&id).await?;
    Ok(redact_settings_for_ui(&tg, updated))
}

#[tauri::command]
pub async fn net_refresh_all_subscriptions(
    window: tauri::Window,
    tg: State<'_, Telegram>,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    let updated = tg.refresh_due_subscriptions(true).await?;
    Ok(redact_settings_for_ui(&tg, updated))
}

#[tauri::command]
pub async fn net_set_media_route(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    mode: String,
    proxy_id: Option<String>,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    let updated = tg.settings.set_media_route(&mode, proxy_id.as_deref())?;
    crate::net::http_client::clear_client_cache();
    crate::net::webproxy::clear_client_cache();
    crate::net::hysteria2::clear_connection_pool();
    tg.spawn_reconnect_all();
    Ok(redact_settings_for_ui(&tg, updated))
}

#[tauri::command]
pub async fn set_account_privacy(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    profile: crate::settings::AccountPrivacyProfile,
    field: Option<String>,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    crate::tg::validate_slot(&slot)?;
    if tg.security.is_slot_hidden_now(&slot) {
        return Err(UiError::new("ACCOUNT_HIDDEN", "аккаунт скрыт"));
    }
    let updated = tg
        .settings
        .set_account_privacy(&slot, profile, field.as_deref())?;
    Ok(redact_settings_for_ui(&tg, updated))
}

#[tauri::command]
pub async fn patch_global_privacy(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    patch: crate::settings::GlobalPrivacyPatch,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    let settings = std::sync::Arc::clone(&tg.settings);
    let updated = tokio::task::spawn_blocking(move || settings.patch_global_privacy(patch))
        .await
        .map_err(UiError::internal)??;
    Ok(redact_settings_for_ui(&tg, updated))
}

#[tauri::command]
pub async fn patch_account_privacy(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    patch: crate::settings::AccountPrivacyPatch,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    crate::tg::validate_slot(&slot)?;
    if tg.security.is_slot_hidden_now(&slot) {
        return Err(UiError::new("ACCOUNT_HIDDEN", "аккаунт скрыт"));
    }
    let updated = tg.settings.patch_account_privacy(&slot, patch)?;
    Ok(redact_settings_for_ui(&tg, updated))
}

#[tauri::command]
pub async fn toggle_account_ghost(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    crate::tg::validate_slot(&slot)?;
    if tg.security.is_slot_hidden_now(&slot) {
        return Err(UiError::new("ACCOUNT_HIDDEN", "аккаунт скрыт"));
    }
    let updated = tg.settings.toggle_account_ghost(&slot)?;
    Ok(redact_settings_for_ui(&tg, updated))
}

#[tauri::command]
pub async fn clear_account_privacy(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    crate::tg::validate_slot(&slot)?;
    if tg.security.is_slot_hidden_now(&slot) {
        return Err(UiError::new("ACCOUNT_HIDDEN", "аккаунт скрыт"));
    }
    let updated = tg.settings.clear_account_privacy(&slot)?;
    Ok(redact_settings_for_ui(&tg, updated))
}

#[tauri::command]
pub async fn toggle_spoiler_chat(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    peer_id: i64,
    enabled: bool,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    crate::tg::validate_slot(&slot)?;
    if tg.security.is_slot_hidden_now(&slot) {
        return Err(UiError::new("ACCOUNT_HIDDEN", "аккаунт скрыт"));
    }
    let updated = tg.settings.toggle_spoiler_chat(&slot, peer_id, enabled)?;
    Ok(redact_settings_for_ui(&tg, updated))
}

#[tauri::command]
pub async fn security_status(
    window: tauri::Window,
    tg: State<'_, Telegram>,
) -> Result<crate::security::SecurityStatus, UiError> {
    ensure_main_window(&window)?;
    Ok(tg.security.status())
}

#[tauri::command]
pub async fn security_set_pin(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    current_pin: Option<String>,
    new_pin: String,
) -> Result<crate::security::SecurityStatus, UiError> {
    ensure_main_window(&window)?;
    let sec = std::sync::Arc::clone(&tg.security);
    let status = tokio::task::spawn_blocking(move || sec.set_pin(current_pin.as_deref(), &new_pin))
        .await
        .map_err(UiError::internal)??;
    crate::updates::set_account_count(tg.visible_slots().len());
    tg.recompute_unread();
    Ok(status)
}

#[tauri::command]
pub async fn security_clear_pin(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    current_pin: String,
) -> Result<crate::security::SecurityStatus, UiError> {
    ensure_main_window(&window)?;
    let sec = std::sync::Arc::clone(&tg.security);
    let status = tokio::task::spawn_blocking(move || sec.clear_pin(&current_pin))
        .await
        .map_err(UiError::internal)??;
    crate::updates::set_account_count(tg.visible_slots().len());
    tg.recompute_unread();
    Ok(status)
}

#[tauri::command]
pub async fn security_set_panic_pin(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    current_pin: Option<String>,
    panic_pin: Option<String>,
) -> Result<crate::security::SecurityStatus, UiError> {
    ensure_main_window(&window)?;
    let sec = std::sync::Arc::clone(&tg.security);
    tokio::task::spawn_blocking(move || {
        sec.set_panic_pin(current_pin.as_deref(), panic_pin.as_deref())
    })
    .await
    .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn security_verify_pin(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    pin: String,
) -> Result<crate::security::PinVerifyResult, UiError> {
    ensure_main_window(&window)?;
    let sec = std::sync::Arc::clone(&tg.security);
    let mut res = tokio::task::spawn_blocking(move || sec.verify_pin(&pin))
        .await
        .map_err(UiError::internal)??;
    if res.outcome == crate::security::PinOutcome::Panic {
        let (wiped, failed) = tg.panic_wipe_hidden().await;
        res.wiped_slots = wiped;
        res.failed_slots = failed;
        res.status = tg.security.status();
    } else if res.outcome == crate::security::PinOutcome::Ok {
        crate::updates::set_account_count(tg.visible_slots().len());
        tg.recompute_unread();
    }
    Ok(res)
}

#[tauri::command]
pub async fn security_lock_hidden(
    window: tauri::Window,
    tg: State<'_, Telegram>,
) -> Result<crate::security::SecurityStatus, UiError> {
    ensure_main_window(&window)?;
    let status = tg.security.lock_hidden();
    let clear_res = crate::windows_notify::clear_all_async().await;
    tg.ensure_visible_active().await;
    crate::updates::set_account_count(tg.visible_slots().len());
    tg.recompute_unread();
    clear_res.map_err(|err| UiError::new("NOTIFICATION_CLEAR_FAILED", err))?;
    Ok(status)
}

#[tauri::command]
pub async fn security_set_hidden_config(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    hidden_slots: Vec<String>,
    safe_slot: Option<String>,
    auto_hide_timeout_sec: i32,
    hide_notifications: bool,
    hide_settings_when_masked: bool,
) -> Result<crate::security::SecurityStatus, UiError> {
    ensure_main_window(&window)?;
    let status = tg.security.set_hidden_config(
        hidden_slots,
        safe_slot,
        auto_hide_timeout_sec,
        hide_notifications,
        hide_settings_when_masked,
    )?;
    tg.ensure_visible_active().await;
    crate::updates::set_account_count(tg.visible_slots().len());
    tg.recompute_unread();
    Ok(status)
}

#[tauri::command]
pub async fn translate_message(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    vault: State<'_, crate::vault::SecretVault>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
    target_lang: Option<String>,
    provider: Option<String>,
    force: Option<bool>,
) -> Result<crate::translate::TranslatedMessage, UiError> {
    ensure_main_window(&window)?;
    crate::translate::translate_message_with_vault(
        &tg,
        Some(&*vault),
        slot.as_deref(),
        peer_id,
        message_id,
        target_lang.as_deref(),
        provider.as_deref(),
        force.unwrap_or(false),
    )
    .await
}

#[tauri::command]
pub async fn translate_poll(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    vault: State<'_, crate::vault::SecretVault>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
    target_lang: Option<String>,
) -> Result<crate::translate::TranslatedPoll, UiError> {
    ensure_main_window(&window)?;
    crate::translate::translate_poll_with_vault(
        &tg,
        Some(&*vault),
        slot.as_deref(),
        peer_id,
        message_id,
        target_lang.as_deref(),
    )
    .await
}

#[tauri::command]
pub async fn translate_text(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    vault: State<'_, crate::vault::SecretVault>,
    slot: Option<String>,
    text: String,
    target_lang: Option<String>,
    provider: Option<String>,
) -> Result<crate::translate::TranslatedMessage, UiError> {
    ensure_main_window(&window)?;
    crate::translate::translate_text_with_vault(
        &tg,
        Some(&*vault),
        slot.as_deref(),
        &text,
        target_lang.as_deref(),
        provider.as_deref(),
    )
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn set_translation_settings(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    vault: State<'_, crate::vault::SecretVault>,
    translation_provider: String,
    translation_target_lang: String,
    translation_keep_markdown: bool,
    translation_deepl_key: String,
    llm_provider: String,
    llm_base_url: String,
    llm_model: String,
    llm_api_keys: String,
    llm_system_prompt: String,
    llm_temperature_tenths: u8,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    let updated = tg.settings.set_translation_settings_with_vault(
        &vault,
        &translation_provider,
        &translation_target_lang,
        translation_keep_markdown,
        &translation_deepl_key,
        &llm_provider,
        &llm_base_url,
        &llm_model,
        &llm_api_keys,
        &llm_system_prompt,
        llm_temperature_tenths,
    )?;
    Ok(redact_settings_for_ui(&tg, updated))
}

#[tauri::command]
pub async fn toggle_chat_auto_translate(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    enabled: bool,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    let slot_key = match slot {
        Some(s) if !s.trim().is_empty() => s.trim().to_owned(),
        _ => crate::actions::handles_for_action(&tg, None).await?.slot,
    };
    if tg.security.is_slot_hidden_now(&slot_key) {
        return Err(UiError::new("ACCOUNT_HIDDEN", "аккаунт скрыт"));
    }
    let updated = tg
        .settings
        .toggle_auto_translate_chat(&slot_key, peer_id, enabled)?;
    Ok(redact_settings_for_ui(&tg, updated))
}

#[tauri::command]
pub async fn clear_translations_cache(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
) -> Result<usize, UiError> {
    ensure_main_window(&window)?;
    let handles = crate::actions::handles_for_action(&tg, slot.as_deref()).await?;
    crate::chats::with_db_async(&handles.db, |conn| {
        crate::store::chats::clear_translations_cache(conn)
    })
    .await
}

#[tauri::command]
pub async fn set_voice_bitrate(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    kbps: u16,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    let updated = tg.settings.set_voice_bitrate(kbps)?;
    Ok(redact_settings_for_ui(&tg, updated))
}

#[tauri::command]
pub async fn ban_member(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    user_id: i64,
    banned: bool,
) -> Result<(), UiError> {
    ensure_main_window(&window)?;
    crate::actions::ban_member(&tg, slot.as_deref(), peer_id, user_id, banned).await
}

#[tauri::command]
pub async fn restrict_member(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    user_id: i64,
    until_date: i32,
) -> Result<(), UiError> {
    ensure_main_window(&window)?;
    crate::actions::restrict_member(&tg, slot.as_deref(), peer_id, user_id, until_date).await
}

#[tauri::command]
pub async fn kick_member(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    user_id: i64,
) -> Result<(), UiError> {
    ensure_main_window(&window)?;
    crate::actions::kick_member(&tg, slot.as_deref(), peer_id, user_id).await
}

#[tauri::command]
pub async fn delete_user_messages(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    user_id: i64,
) -> Result<(), UiError> {
    ensure_main_window(&window)?;
    crate::actions::delete_user_messages(&tg, slot.as_deref(), peer_id, user_id).await
}

#[tauri::command]
pub async fn set_recording_audio_mute(window: tauri::Window, muted: bool) -> Result<(), UiError> {
    ensure_main_window(&window)?;
    #[cfg(windows)]
    {
        tokio::task::spawn_blocking(move || crate::windows_shell::set_recording_system_mute(muted))
            .await
            .map_err(UiError::internal)?;
    }
    #[cfg(not(windows))]
    let _ = muted;
    Ok(())
}

#[tauri::command]
pub async fn secret_get(
    window: tauri::Window,
    app: tauri::AppHandle,
    tg: State<'_, Telegram>,
    key: String,
) -> Result<Option<String>, UiError> {
    ensure_main_window(&window)?;
    if let Some(slot) = crate::vault::slot_from_key(&key) {
        if tg.security.is_slot_hidden_now(slot) {
            return Err(UiError::new("ACCOUNT_HIDDEN", "аккаунт скрыт"));
        }
    }
    tokio::task::spawn_blocking(move || {
        use tauri::Manager;
        if let Some(slot) = crate::vault::slot_from_key(&key) {
            if app.state::<Telegram>().security.is_slot_hidden_now(slot) {
                return Err(UiError::new("ACCOUNT_HIDDEN", "аккаунт скрыт"));
            }
        }
        let val = app.state::<crate::vault::SecretVault>().get(&key)?;
        if let Some(slot) = crate::vault::slot_from_key(&key) {
            if app.state::<Telegram>().security.is_slot_hidden_now(slot) {
                return Err(UiError::new("ACCOUNT_HIDDEN", "аккаунт скрыт"));
            }
        }
        Ok(val)
    })
    .await
    .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn secret_set(
    window: tauri::Window,
    app: tauri::AppHandle,
    tg: State<'_, Telegram>,
    key: String,
    value: String,
) -> Result<(), UiError> {
    ensure_main_window(&window)?;
    if let Some(slot) = crate::vault::slot_from_key(&key) {
        if tg.security.is_slot_hidden_now(slot) {
            return Err(UiError::new("ACCOUNT_HIDDEN", "аккаунт скрыт"));
        }
    }
    tokio::task::spawn_blocking(move || {
        use tauri::Manager;
        if let Some(slot) = crate::vault::slot_from_key(&key) {
            if app.state::<Telegram>().security.is_slot_hidden_now(slot) {
                return Err(UiError::new("ACCOUNT_HIDDEN", "аккаунт скрыт"));
            }
        }
        app.state::<crate::vault::SecretVault>().set(&key, &value)
    })
    .await
    .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn secret_delete(
    window: tauri::Window,
    app: tauri::AppHandle,
    tg: State<'_, Telegram>,
    key: String,
) -> Result<bool, UiError> {
    ensure_main_window(&window)?;
    if let Some(slot) = crate::vault::slot_from_key(&key) {
        if tg.security.is_slot_hidden_now(slot) {
            return Err(UiError::new("ACCOUNT_HIDDEN", "аккаунт скрыт"));
        }
    }
    tokio::task::spawn_blocking(move || {
        use tauri::Manager;
        if let Some(slot) = crate::vault::slot_from_key(&key) {
            if app.state::<Telegram>().security.is_slot_hidden_now(slot) {
                return Err(UiError::new("ACCOUNT_HIDDEN", "аккаунт скрыт"));
            }
        }
        app.state::<crate::vault::SecretVault>().delete(&key)
    })
    .await
    .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn secret_wipe_slot(
    window: tauri::Window,
    app: tauri::AppHandle,
    tg: State<'_, Telegram>,
    slot: String,
) -> Result<usize, UiError> {
    ensure_main_window(&window)?;
    crate::tg::validate_slot(&slot)?;
    if tg.security.is_slot_hidden_now(&slot) {
        return Err(UiError::new("ACCOUNT_HIDDEN", "аккаунт скрыт"));
    }
    tokio::task::spawn_blocking(move || {
        use tauri::Manager;
        if app.state::<Telegram>().security.is_slot_hidden_now(&slot) {
            return Err(UiError::new("ACCOUNT_HIDDEN", "аккаунт скрыт"));
        }
        app.state::<crate::vault::SecretVault>().wipe_slot(&slot)
    })
    .await
    .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn app_passcode_status(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> Result<crate::vault::AppPasscodeStatus, UiError> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || {
        use tauri::Manager;
        app.state::<crate::vault::AppPasscodeStore>().status()
    })
    .await
    .map_err(UiError::internal)
}

#[tauri::command]
pub async fn app_passcode_set(
    window: tauri::Window,
    app: tauri::AppHandle,
    pin: String,
    auto_lock_minutes: u16,
    panic_pin: Option<String>,
) -> Result<crate::vault::AppPasscodeStatus, UiError> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || {
        use tauri::Manager;
        app.state::<crate::vault::AppPasscodeStore>().set(
            &pin,
            auto_lock_minutes,
            panic_pin.as_deref(),
        )
    })
    .await
    .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn app_passcode_migrate(
    window: tauri::Window,
    app: tauri::AppHandle,
    salt_hex: String,
    pin_hash_hex: String,
    panic_salt_hex: Option<String>,
    panic_hash_hex: Option<String>,
    auto_lock_minutes: u16,
) -> Result<crate::vault::AppPasscodeStatus, UiError> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || {
        use tauri::Manager;
        app.state::<crate::vault::AppPasscodeStore>()
            .migrate_legacy(
                &salt_hex,
                &pin_hash_hex,
                panic_salt_hex.as_deref(),
                panic_hash_hex.as_deref(),
                auto_lock_minutes,
            )
    })
    .await
    .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn app_passcode_set_autolock(
    window: tauri::Window,
    app: tauri::AppHandle,
    minutes: u16,
) -> Result<crate::vault::AppPasscodeStatus, UiError> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || {
        use tauri::Manager;
        app.state::<crate::vault::AppPasscodeStore>()
            .set_autolock(minutes)
    })
    .await
    .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn app_passcode_clear_panic(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> Result<crate::vault::AppPasscodeStatus, UiError> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || {
        use tauri::Manager;
        app.state::<crate::vault::AppPasscodeStore>().clear_panic()
    })
    .await
    .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn app_passcode_clear(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> Result<crate::vault::AppPasscodeStatus, UiError> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || {
        use tauri::Manager;
        app.state::<crate::vault::AppPasscodeStore>().clear()
    })
    .await
    .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn app_passcode_lock(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> Result<(), UiError> {
    ensure_main_window(&window)?;
    let app_for_lock = app.clone();
    tokio::task::spawn_blocking(move || {
        use tauri::Manager;
        app_for_lock
            .state::<crate::vault::AppPasscodeStore>()
            .lock();
    })
    .await
    .map_err(UiError::internal)?;
    crate::windows_notify::clear_all_async()
        .await
        .map_err(|err| UiError::new("NOTIFICATION_CLEAR_FAILED", err))
}

#[tauri::command]
pub async fn app_passcode_verify(
    window: tauri::Window,
    app: tauri::AppHandle,
    input: String,
) -> Result<crate::vault::AppPasscodeVerifyResult, UiError> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || {
        use tauri::Manager;
        app.state::<crate::vault::AppPasscodeStore>().verify(&input)
    })
    .await
    .map_err(UiError::internal)
}

#[tauri::command]
pub async fn mark_voice_read(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
) -> Result<(), UiError> {
    ensure_main_window(&window)?;
    chats::mark_voice_read(&tg, slot.as_deref(), peer_id, message_id).await
}

#[tauri::command]
pub async fn save_cloud_draft(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    topic_id: Option<i32>,
    text: String,
    reply_to_id: Option<i32>,
    no_webpage: Option<bool>,
) -> Result<(), UiError> {
    ensure_main_window(&window)?;
    actions::save_cloud_draft(
        &tg,
        slot.as_deref(),
        peer_id,
        topic_id,
        &text,
        reply_to_id,
        no_webpage.unwrap_or(false),
    )
    .await
}

#[tauri::command]
pub async fn get_cloud_drafts(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
) -> Result<Vec<actions::CloudDraft>, UiError> {
    ensure_main_window(&window)?;
    actions::get_cloud_drafts(&tg, slot.as_deref()).await
}

#[tauri::command]
pub async fn media_stream_url(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
) -> Result<String, UiError> {
    ensure_main_window(&window)?;
    let handles = actions::handles_for_action(&tg, slot.as_deref()).await?;
    crate::media_stream::build_stream_url(&handles.slot, peer_id, message_id)
}

#[tauri::command]
pub async fn repeat_as_copy(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    ids: Vec<i32>,
    topic_id: Option<i32>,
) -> Result<crate::actions::ForwardResult, UiError> {
    ensure_main_window(&window)?;
    Box::pin(actions::repeat_as_copy(&tg, slot.as_deref(), peer_id, &ids, topic_id)).await
}

#[tauri::command]
pub fn filter_preset_packs(
    window: tauri::Window,
) -> Result<Vec<crate::regex_filter::FilterPresetPack>, UiError> {
    ensure_main_window(&window)?;
    Ok(crate::regex_filter::builtin_preset_packs())
}

#[tauri::command]
pub async fn filter_match_batch(
    window: tauri::Window,
    preset_ids: Vec<String>,
    custom_rules: Vec<String>,
    texts: Vec<String>,
) -> Result<crate::regex_filter::FilterBatchResponse, UiError> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || {
        crate::regex_filter::match_batch(&preset_ids, &custom_rules, &texts)
    })
    .await
    .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn transcribe_audio_bytes(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    audio_b64: String,
    mime_type: String,
    api_key: String,
    model: String,
    language: Option<String>,
) -> Result<String, UiError> {
    ensure_main_window(&window)?;
    crate::transcribe::transcribe_audio_bytes(&tg, audio_b64, mime_type, api_key, model, language)
        .await
}

#[tauri::command]
pub fn get_system_accent(window: tauri::Window) -> Result<Option<String>, UiError> {
    ensure_main_window(&window)?;
    #[cfg(windows)]
    {
        Ok(crate::windows_shell::windows_dwm_accent_hex())
    }
    #[cfg(not(windows))]
    {
        Ok(None)
    }
}

#[tauri::command]
pub async fn load_instant_view(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    url: String,
) -> Result<Option<crate::instant_view::InstantViewArticle>, UiError> {
    ensure_main_window(&window)?;
    crate::instant_view::load_instant_view(&tg, slot.as_deref(), &url).await
}

#[tauri::command]
pub async fn stories_list(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
) -> Result<Vec<crate::stories::PeerStoryGroup>, UiError> {
    ensure_main_window(&window)?;
    crate::stories::list_stories(&tg, slot.as_deref()).await
}

#[tauri::command]
pub async fn stories_for_peer(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
) -> Result<Vec<crate::stories::StoryRow>, UiError> {
    ensure_main_window(&window)?;
    crate::stories::peer_stories(&tg, slot.as_deref(), peer_id).await
}

#[tauri::command]
pub async fn story_media(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    story_id: i32,
    media_key: Option<String>,
    refresh: Option<bool>,
) -> Result<Option<String>, UiError> {
    ensure_main_window(&window)?;
    crate::stories::story_media_path(
        &tg,
        slot.as_deref(),
        peer_id,
        story_id,
        media_key.as_deref(),
        refresh.unwrap_or(false),
    )
    .await
}

#[tauri::command]
pub async fn stories_mark_read(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    max_id: i32,
) -> Result<bool, UiError> {
    ensure_main_window(&window)?;
    crate::stories::mark_stories_read(&tg, slot.as_deref(), peer_id, max_id).await
}

#[tauri::command]
pub async fn render_username_qr(
    window: tauri::Window,
    username: String,
    dark_hex: Option<String>,
    light_hex: Option<String>,
) -> Result<String, UiError> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || {
        crate::tg::render_username_qr(&username, dark_hex.as_deref(), light_hex.as_deref())
    })
    .await
    .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn channel_recommendations(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: Option<i64>,
) -> Result<Vec<actions::RecommendedChannel>, UiError> {
    ensure_main_window(&window)?;
    actions::channel_recommendations(&tg, slot.as_deref(), peer_id).await
}

#[tauri::command]
pub async fn query_inline_bot(window: tauri::Window, tg: State<'_, Telegram>, slot: String, bot_username: String, peer_id: i64, query: String, offset: String, request_key: String, sequence: u32) -> Result<crate::inline_bots::InlineBotPage, UiError> {
    ensure_main_window(&window)?;
    crate::inline_bots::query(&tg, &slot, &bot_username, peer_id, &query, &offset, &request_key, sequence).await
}
#[tauri::command]
pub async fn cancel_inline_bot_query(window: tauri::Window, tg: State<'_, Telegram>, slot: String, request_key: String, sequence: u32) -> Result<(), UiError> {
    ensure_main_window(&window)?;
    crate::inline_bots::cancel(&tg, &slot, &request_key, sequence).await
}
#[tauri::command]
pub async fn send_inline_bot_result(window: tauri::Window, tg: State<'_, Telegram>, slot: String, peer_id: i64, query_id: String, result_id: String, reply_to: Option<i32>, silent: bool, topic_id: Option<i32>, hide_via: bool) -> Result<MessageRow, UiError> {
    ensure_main_window(&window)?;
    crate::inline_bots::send(&tg, &slot, peer_id, &query_id, &result_id, reply_to, silent, topic_id, hide_via).await
}
#[tauri::command]
pub async fn inline_bot_result_media(window: tauri::Window, tg: State<'_, Telegram>, slot: String, peer_id: i64, query_id: String, result_id: String, animated: bool) -> Result<Option<(String, String)>, UiError> {
    ensure_main_window(&window)?;
    crate::inline_bots::result_media(&tg, &slot, peer_id, &query_id, &result_id, animated).await
}
#[tauri::command]
pub async fn start_inline_bot(window: tauri::Window, tg: State<'_, Telegram>, slot: String, bot_username: String, start_param: String) -> Result<i64, UiError> {
    ensure_main_window(&window)?;
    crate::inline_bots::start_pm(&tg, &slot, &bot_username, &start_param).await
}

#[tauri::command]
pub async fn saved_sources_page(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    cursor: Option<String>,
    tag: Option<String>,
    limit: Option<u32>,
) -> Result<crate::saved_sources::SavedSourcesPage, UiError> {
    ensure_main_window(&window)?;
    crate::saved_sources::saved_sources_page(&tg, slot.as_deref(), cursor.as_deref(), tag.as_deref(), limit).await
}

#[tauri::command]
pub async fn chat_permissions(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    peer_id: i64,
    slot: Option<String>,
) -> Result<crate::admin_tools::ChatPermissionsSnapshot, UiError> {
    ensure_main_window(&window)?;
    crate::admin_tools::chat_permissions(&tg, peer_id, slot.as_deref()).await
}

#[tauri::command]
pub async fn chat_admins(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    peer_id: i64,
    offset: Option<i32>,
    limit: Option<i32>,
    slot: Option<String>,
) -> Result<crate::admin_tools::AdminMembersPage, UiError> {
    ensure_main_window(&window)?;
    crate::admin_tools::chat_admins(&tg, peer_id, offset, limit, slot.as_deref()).await
}

#[tauri::command]
pub async fn chat_admin_log(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    peer_id: i64,
    query: Option<String>,
    max_id: Option<i64>,
    limit: Option<u32>,
    slot: Option<String>,
) -> Result<crate::admin_tools::AdminLogPage, UiError> {
    ensure_main_window(&window)?;
    crate::admin_tools::chat_admin_log(&tg, peer_id, query.as_deref(), max_id, limit, slot.as_deref()).await
}

#[tauri::command]
pub async fn list_scheduled_messages(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    peer_id: i64,
    slot: Option<String>,
) -> Result<Vec<crate::scheduled_queue::ScheduledMessageItem>, UiError> {
    ensure_main_window(&window)?;
    crate::scheduled_queue::list_scheduled_messages(&tg, peer_id, slot.as_deref()).await
}

#[tauri::command]
pub async fn send_scheduled_now(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    peer_id: i64,
    ids: Vec<i32>,
    slot: Option<String>,
) -> Result<Vec<i32>, UiError> {
    ensure_main_window(&window)?;
    crate::scheduled_queue::send_scheduled_now(&tg, peer_id, ids, slot.as_deref()).await
}

#[tauri::command]
pub async fn delete_scheduled_messages(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    peer_id: i64,
    ids: Vec<i32>,
    slot: Option<String>,
) -> Result<Vec<i32>, UiError> {
    ensure_main_window(&window)?;
    crate::scheduled_queue::delete_scheduled_messages(&tg, peer_id, ids, slot.as_deref()).await
}

#[tauri::command]
pub async fn reschedule_message(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    peer_id: i64,
    id: i32,
    schedule_date: i32,
    slot: Option<String>,
) -> Result<crate::scheduled_queue::ScheduledMessageItem, UiError> {
    ensure_main_window(&window)?;
    crate::scheduled_queue::reschedule_message(&tg, peer_id, id, schedule_date, slot.as_deref()).await
}

const BLOCKED_OPEN_EXTENSIONS: &[&str] = &[
    "exe", "bat", "cmd", "com", "msi", "ps1", "vbs", "vbe", "js", "jse",
    "wsf", "wsh", "scr", "pif", "lnk", "hta", "reg", "cpl", "app", "command", "sh",
];

fn is_unc_path(raw: &str) -> bool {
    raw.starts_with("\\\\")
        || raw.starts_with("//")
        || raw.to_ascii_uppercase().starts_with(r"\\?\UNC\")
}

fn validate_downloaded_file_path_in_roots(
    raw_path: &str,
    allowed_roots: &[std::path::PathBuf],
) -> Result<std::path::PathBuf, UiError> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err(UiError::new("INVALID_PATH", "Путь к файлу не указан"));
    }
    if is_unc_path(trimmed) {
        return Err(UiError::new("FORBIDDEN", "Открытие сетевых (UNC) путей запрещено"));
    }
    if allowed_roots.is_empty() {
        return Err(UiError::new(
            "FORBIDDEN",
            "Открытие файлов вне каталогов загрузок и документов запрещено",
        ));
    }
    let path = std::path::Path::new(trimmed);
    if path
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(UiError::new("FORBIDDEN", "Обход каталогов (..) запрещён"));
    }
    let metadata = std::fs::metadata(path)
        .map_err(|_| UiError::new("NOT_FOUND", "Файл не найден"))?;
    if !metadata.is_file() {
        return Err(UiError::new("INVALID_PATH", "Указанный путь не является файлом"));
    }
    let canonical = std::fs::canonicalize(path)
        .map_err(|_| UiError::new("NOT_FOUND", "Не удалось проверить путь к файлу"))?;
    if let Some(ext) = canonical.extension().and_then(|e| e.to_str()) {
        let lower = ext.to_ascii_lowercase();
        if BLOCKED_OPEN_EXTENSIONS.contains(&lower.as_str()) {
            return Err(UiError::new(
                "FORBIDDEN",
                "Открытие исполняемых файлов и скриптов запрещено",
            ));
        }
    }
    if !allowed_roots.iter().any(|root| canonical.starts_with(root)) {
        return Err(UiError::new(
            "FORBIDDEN",
            "Открытие файлов вне каталогов загрузок и документов запрещено",
        ));
    }
    Ok(canonical)
}

#[tauri::command]
pub async fn open_downloaded_file(
    window: tauri::Window,
    app: tauri::AppHandle,
    path: String,
) -> Result<(), UiError> {
    ensure_main_window(&window)?;
    let folders = media_export_folders(&app, false);
    let allowed_roots: Vec<std::path::PathBuf> = [folders.downloads, folders.documents]
        .into_iter()
        .flatten()
        .filter_map(|dir| std::fs::canonicalize(dir).ok())
        .collect();
    let canonical = validate_downloaded_file_path_in_roots(&path, &allowed_roots)?;
    // Re-validate immediately before handing the canonical path to the OS opener.
    let rechecked =
        validate_downloaded_file_path_in_roots(&canonical.to_string_lossy(), &allowed_roots)?;
    tauri_plugin_opener::OpenerExt::opener(&app)
        .open_path(rechecked.to_string_lossy(), None::<&str>)
        .map_err(|e| UiError::new("OPEN_FAILED", format!("Не удалось открыть файл: {e}")))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowMotionState {
    pub minimized: bool,
    pub visible: bool,
    pub focused: bool,
    pub bg_idle: bool,
}

#[tauri::command]
pub fn window_motion_state(window: tauri::Window) -> Result<WindowMotionState, UiError> {
    ensure_main_window(&window)?;
    Ok(WindowMotionState {
        minimized: window.is_minimized().unwrap_or(false),
        visible: window.is_visible().unwrap_or(true),
        focused: window.is_focused().unwrap_or(true),
        bg_idle: crate::webview::is_blur_idle(),
    })
}

#[cfg(test)]
mod pdf_command_tests {
    use super::*;

    #[test]
    fn read_local_pdf_validates_header_size_and_slot() {
        assert!(validate_local_pdf_bytes(b"%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF").is_ok());
        assert_eq!(
            validate_local_pdf_bytes(b"not a pdf").unwrap_err().code,
            "PDF_INVALID"
        );
        let mut oversized = b"%PDF-1.4\n".to_vec();
        oversized.resize(MAX_LOCAL_PDF_BYTES + 1, b' ');
        assert_eq!(
            validate_local_pdf_bytes(&oversized).unwrap_err().code,
            "PDF_TOO_LARGE"
        );
        for bad_slot in ["", "..", "../1", "a/b", "a\\b"] {
            assert_eq!(
                resolve_validated_pdf_slot(Some(bad_slot)).unwrap_err().code,
                "INVALID_SLOT"
            );
        }
        assert_eq!(resolve_validated_pdf_slot(Some("1")).unwrap(), "1");
    }

    #[test]
    fn open_downloaded_file_validates_path_type_and_blocks_executables() {
        let base = std::env::temp_dir().join(format!(
            "project-alpha-open-test-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        let allowed_dir = base.join("downloads");
        let outside_dir = base.join("outside");
        std::fs::create_dir_all(&allowed_dir).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();
        let allowed_roots = vec![std::fs::canonicalize(&allowed_dir).unwrap()];

        assert_eq!(
            validate_downloaded_file_path_in_roots("", &allowed_roots)
                .unwrap_err()
                .code,
            "INVALID_PATH"
        );
        assert_eq!(
            validate_downloaded_file_path_in_roots("   ", &allowed_roots)
                .unwrap_err()
                .code,
            "INVALID_PATH"
        );
        assert_eq!(
            validate_downloaded_file_path_in_roots(&allowed_dir.to_string_lossy(), &allowed_roots)
                .unwrap_err()
                .code,
            "INVALID_PATH"
        );
        assert_eq!(
            validate_downloaded_file_path_in_roots(
                &allowed_dir.join("missing.pdf").to_string_lossy(),
                &allowed_roots
            )
            .unwrap_err()
            .code,
            "NOT_FOUND"
        );

        for ext in ["exe", "BAT", "cmd", "ps1", "vbs", "js", "lnk", "sh", "msi"] {
            let p = allowed_dir.join(format!("payload.{ext}"));
            std::fs::write(&p, b"data").unwrap();
            assert_eq!(
                validate_downloaded_file_path_in_roots(&p.to_string_lossy(), &allowed_roots)
                    .unwrap_err()
                    .code,
                "FORBIDDEN",
                "expected .{ext} to be blocked"
            );
        }

        let safe = allowed_dir.join("report.pdf");
        std::fs::write(&safe, b"%PDF-1.4\n%%EOF").unwrap();
        assert!(validate_downloaded_file_path_in_roots(&safe.to_string_lossy(), &allowed_roots).is_ok());

        // Empty allowed_roots fails closed with FORBIDDEN.
        assert_eq!(
            validate_downloaded_file_path_in_roots(&safe.to_string_lossy(), &[])
                .unwrap_err()
                .code,
            "FORBIDDEN"
        );

        // File outside allowed roots is rejected with FORBIDDEN.
        let outside_file = outside_dir.join("secret.pdf");
        std::fs::write(&outside_file, b"%PDF-1.4\n%%EOF").unwrap();
        assert_eq!(
            validate_downloaded_file_path_in_roots(&outside_file.to_string_lossy(), &allowed_roots)
                .unwrap_err()
                .code,
            "FORBIDDEN"
        );

        // UNC paths are explicitly rejected.
        for unc in [r"\\server\share\file.pdf", "//server/share/file.pdf", r"\\?\UNC\server\share\file.pdf"] {
            assert_eq!(
                validate_downloaded_file_path_in_roots(unc, &allowed_roots)
                    .unwrap_err()
                    .code,
                "FORBIDDEN",
                "expected UNC path {unc} to be blocked"
            );
        }

        // Parent directory traversal (..) is explicitly rejected.
        let traversal = allowed_dir.join("..").join("outside").join("secret.pdf");
        assert_eq!(
            validate_downloaded_file_path_in_roots(&traversal.to_string_lossy(), &allowed_roots)
                .unwrap_err()
                .code,
            "FORBIDDEN"
        );

        // Symlink resolving outside allowed roots is blocked when OS permits creating symlinks.
        #[cfg(windows)]
        {
            let link_path = allowed_dir.join("escape.pdf");
            if std::os::windows::fs::symlink_file(&outside_file, &link_path).is_ok() {
                assert_eq!(
                    validate_downloaded_file_path_in_roots(&link_path.to_string_lossy(), &allowed_roots)
                        .unwrap_err()
                        .code,
                    "FORBIDDEN"
                );
            }
        }
        #[cfg(unix)]
        {
            let link_path = allowed_dir.join("escape.pdf");
            if std::os::unix::fs::symlink(&outside_file, &link_path).is_ok() {
                assert_eq!(
                    validate_downloaded_file_path_in_roots(&link_path.to_string_lossy(), &allowed_roots)
                        .unwrap_err()
                        .code,
                    "FORBIDDEN"
                );
            }
        }

        let _ = std::fs::remove_dir_all(&base);
    }
}
