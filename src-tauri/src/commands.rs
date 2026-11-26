//! IPC surface: thin wrappers, all logic lives in the modules they call.
//!
//! The API hash never travels back to the frontend; `save_keys` is the only
//! command that carries it, and only inbound.

use tauri::Manager;
use tauri::State;
use tauri::ipc::Channel;

use crate::actions;
use crate::chats::{
    self, BirthdayEntry, DialogPage, GroupMemberRow, MessageDetailsExport,
    MessageTechnicalDetails, PeerInfo, PinnedSummary, SessionDeviceInfo,
};
use crate::cleaner::{self, CleanerProgress};
use crate::error::UiError;
use crate::local_channels::{
    self, AddLocalChannelResult, ChannelStatus, RefreshLocalChannelsResult,
};
use crate::round_inspect::{self, RoundVideoReport};
use crate::round_window::{self, RoundWindowCommand, RoundWindowSession};
use crate::scam_registry::{self, ScamRegistry, ScamRegistryMatch, ScamRegistryStatus};
use crate::settings::AppSettings;
use crate::store::chats::{
    ApproxActivity, DialogRow, LocalChannelRow, LocalMessagePin, MessageRow, Presence,
    QuotePreview,
};
use crate::tg::{AccountInfo, Telegram, UiState};
use crate::transcribe;
use crate::updates::UiEventEnvelope;

type Reply = Result<UiState, UiError>;

fn ensure_main_window(window: &tauri::Window) -> Result<(), UiError> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err(UiError::new(
            "FORBIDDEN_WINDOW",
            "command not allowed from this window",
        ))
    }
}

/// The accounts on disk with per-account unread; the drawer's list.
#[tauri::command]
pub async fn accounts_list(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> Result<Vec<AccountInfo>, UiError> {
    ensure_main_window(&window)?;
    // Opening every account's database (pragmas, quick_check) is slow file
    // IO; a sync command would block Tauri's main thread for all of it.
    Ok(
        tauri::async_runtime::spawn_blocking(move || app.state::<Telegram>().accounts_list())
            .await
            .unwrap_or_default(),
    )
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
pub async fn request_code(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    phone: String,
) -> Reply {
    ensure_main_window(&window)?;
    tg.request_code(&phone).await
}

#[tauri::command]
pub async fn submit_code(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    code: String,
) -> Reply {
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
) -> Result<Vec<DialogRow>, UiError> {
    ensure_main_window(&window)?;
    chats::cached_dialogs(&tg, slot.as_deref()).await
}

#[tauri::command]
pub async fn load_dialogs(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    reset: bool,
) -> Result<DialogPage, UiError> {
    ensure_main_window(&window)?;
    chats::load_dialogs(&tg, slot.as_deref(), reset).await
}

#[tauri::command]
pub async fn cached_history(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    before_id: Option<i32>,
    limit: usize,
) -> Result<Vec<MessageRow>, UiError> {
    ensure_main_window(&window)?;
    chats::cached_history(&tg, slot.as_deref(), peer_id, before_id, limit).await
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
) -> Result<Vec<MessageRow>, UiError> {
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
) -> Result<Vec<MessageRow>, UiError> {
    ensure_main_window(&window)?;
    chats::messages_around(&tg, slot.as_deref(), peer_id, message_id, limit).await
}

#[tauri::command]
pub async fn send_message(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    text: String,
    reply_to: Option<i32>,
) -> Result<MessageRow, UiError> {
    ensure_main_window(&window)?;
    chats::send_message(&tg, slot.as_deref(), peer_id, &text, reply_to).await
}

type Done = Result<(), UiError>;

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
        peer_id: header("x-peer").parse().map_err(|_| UiError::new("BAD_REQUEST", "peer"))?,
        name: header("x-name"),
        caption: header("x-caption"),
        reply_to: header("x-reply-to").parse().ok(),
        as_photo: header("x-as-photo") == "1",
        token: header("x-token"),
        video: actions::parse_video(&header("x-video")),
    };
    let slot = header("x-slot");
    let token = file.token.clone();
    if header("x-staged") == "1" {
        // Chunk-staged: the bytes are on disk; upload_stream reads them back in
        // chunks, so a large file never sits whole in memory.
        let path = actions::staging_path(&slot, &token)?;
        let size = std::fs::metadata(&path)?.len();
        let result = actions::send_file_staged(&tg, &slot, file, &path, size).await;
        actions::discard_staged(&slot, &token);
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
    let peer: i64 = header("x-peer").parse().map_err(|_| UiError::new("BAD_REQUEST", "peer"))?;
    let reply_to = header("x-reply-to").parse().ok();
    let slot = header("x-slot");
    actions::send_voice(&tg, &slot, peer, reply_to, bytes).await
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
        let path = actions::staging_path(&slot, &token)?;
        let size = std::fs::metadata(&path)?.len();
        let result = actions::upload_file_staged(&tg, &slot, &name, &token, &path, size).await;
        actions::discard_staged(&slot, &token);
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
    let token = header("x-token");
    let offset: u64 = header("x-offset").parse().map_err(|_| UiError::new("BAD_REQUEST", "offset"))?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(UiError::new("BAD_REQUEST", "expected chunk bytes"));
    };
    // The window stages 1 MiB pieces; the shared fallback cap keeps a caller
    // from appending an arbitrary body in one call.
    actions::raw_body_within_cap(bytes)?;
    // The append is blocking disk I/O; keep it off the async workers.
    let bytes = bytes.to_vec();
    tauri::async_runtime::spawn_blocking(move || actions::stage_chunk(&slot, &token, &bytes, offset))
        .await
        .map_err(UiError::internal)?
}

#[tauri::command]
pub async fn send_album(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: String,
    peer_id: i64,
    items: Vec<actions::AlbumItem>,
    caption: String,
    reply_to: Option<i32>,
) -> Result<Vec<MessageRow>, UiError> {
    ensure_main_window(&window)?;
    actions::send_album(&tg, &slot, peer_id, items, &caption, reply_to).await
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
        assert_eq!(decode_header("%D0%A4%D0%BE%D1%82%D0%BE%20.jpg"), "Фото .jpg");
        assert_eq!(decode_header("plain"), "plain");
        assert_eq!(decode_header("50%"), "50%");
        assert_eq!(decode_header("%zz"), "%zz");
    }

    #[test]
    fn last_seen_sql_errors_are_not_masked_as_missing() {
        let db = crate::store::open(":memory:").unwrap();
        db.lock().unwrap().execute_batch("DROP TABLE last_seen").unwrap();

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
            "tg://resolve?domain=kyus",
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
}

/// Unread for the title bar, tray and taskbar. The window's list is the
/// real-time truth for ITS (active) account; the tray shows every account,
/// so the other slots' counters are added from the cache (live handles /
/// light opens, no quick_check). The backend's own recompute (`on_unread`)
/// covers tray-only mode, when no window is attached to send its total.
#[tauri::command]
pub async fn set_unread(window: tauri::Window, app: tauri::AppHandle, unread: u32) -> Done {
    ensure_main_window(&window)?;
    let handle = app.clone();
    let total = tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        match handle.try_state::<Telegram>() {
            Some(tg) => unread.saturating_add(tg.other_slots_unread()),
            None => unread,
        }
    })
    .await
    .unwrap_or(unread);
    crate::mem::UNREAD.store(total, std::sync::atomic::Ordering::Relaxed);
    crate::tray::refresh_unread(&app);
    Ok(())
}

#[tauri::command]
pub async fn set_desktop_appearance(
    window: tauri::Window,
    app: tauri::AppHandle,
    accent: String,
    light: bool,
    icon: String,
) -> Done {
    ensure_main_window(&window)?;
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || crate::tray::set_appearance(&app, &accent, light, &icon))
            .await
            .map_err(|error| UiError::internal(error.to_string()))?
    }
    #[cfg(not(windows))]
    {
        let _ = (app, accent, light, icon);
        Ok(())
    }
}

/// The chat open in the window (or none), so its messages do not ring.
#[tauri::command]
pub fn set_active_chat(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    peer_id: Option<i64>,
) -> Done {
    ensure_main_window(&window)?;
    tg.set_active_chat(peer_id);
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
pub async fn search_chat(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    query: String,
) -> Result<Vec<MessageRow>, UiError> {
    ensure_main_window(&window)?;
    actions::search_chat(&tg, slot.as_deref(), peer_id, &query, 50).await
}

#[tauri::command]
pub async fn search_global(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    query: String,
) -> Result<Vec<actions::FoundMessage>, UiError> {
    ensure_main_window(&window)?;
    actions::search_global(&tg, slot.as_deref(), &query, 30).await
}

#[tauri::command]
pub async fn search_people(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    query: String,
) -> Result<Vec<actions::FoundChat>, UiError> {
    ensure_main_window(&window)?;
    actions::search_people(&tg, slot.as_deref(), &query, 20).await
}

#[tauri::command]
pub async fn cache_size(window: tauri::Window, app: tauri::AppHandle) -> Result<u64, UiError> {
    ensure_main_window(&window)?;
    // The tree is resolved under the manager lock (async), the walk itself
    // runs on the blocking pool — never on Tauri's main thread.
    Ok(app.state::<Telegram>().cache_size().await)
}

#[tauri::command]
pub async fn clear_cache(
    window: tauri::Window,
    app: tauri::AppHandle,
    slot: Option<String>,
) -> Result<u64, UiError> {
    ensure_main_window(&window)?;
    // Deleting thousands of cached files is slow disk IO; the method keeps
    // it on the blocking pool and returns the fresh size.
    Ok(app.state::<Telegram>().clear_cache(slot.as_deref()).await)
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
) -> Done {
    ensure_main_window(&window)?;
    actions::set_typing(&tg, slot.as_deref(), peer_id).await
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
    chats::with_db(&handles.db, |conn| {
        let mut stmt = conn.prepare("SELECT peer_id FROM ghost_exceptions")?;
        let ids = stmt
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<Vec<i64>>>()?;
        Ok(ids)
    })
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
    chats::with_db(&handles.db, |conn| {
        let mut stmt = conn.prepare("SELECT peer_id FROM ghost_typing_exceptions")?;
        let ids = stmt
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<Vec<i64>>>()?;
        Ok(ids)
    })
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
    slot: Option<String>,
    peer_id: i64,
) -> Done {
    ensure_main_window(&window)?;
    actions::clear_history(&tg, slot.as_deref(), peer_id).await
}

#[tauri::command]
pub async fn delete_chat(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
) -> Done {
    ensure_main_window(&window)?;
    actions::delete_chat(&tg, slot.as_deref(), peer_id).await
}

#[tauri::command]
pub async fn react(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
    emoji: String,
) -> Done {
    ensure_main_window(&window)?;
    actions::react(&tg, slot.as_deref(), peer_id, message_id, &emoji).await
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
) -> Result<Vec<chats::MessageReactionEntry>, UiError> {
    ensure_main_window(&window)?;
    chats::message_reactions_list(&tg, slot.as_deref(), peer_id, message_id).await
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
    let conn = handles.db.lock().unwrap_or_else(|e| e.into_inner());
    Ok(crate::store::chats::message_read_at(&conn, peer_id, message_id)?)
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
) -> Result<Vec<crate::store::chats::MessageRow>, UiError> {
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
) -> Result<crate::actions::EditedText, UiError> {
    ensure_main_window(&window)?;
    actions::edit_message(&tg, slot.as_deref(), peer_id, message_id, &text).await
}

#[tauri::command]
pub async fn delete_messages(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    ids: Vec<i32>,
    for_everyone: bool,
) -> Done {
    ensure_main_window(&window)?;
    actions::delete_messages(&tg, slot.as_deref(), peer_id, &ids, for_everyone).await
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
) -> Result<crate::actions::ForwardResult, UiError> {
    ensure_main_window(&window)?;
    actions::forward(&tg, slot.as_deref(), from_peer_id, &ids, to_peer_id, drop_author).await
}

#[tauri::command]
pub async fn mark_read(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
) -> Result<(), UiError> {
    ensure_main_window(&window)?;
    chats::mark_read(&tg, slot.as_deref(), peer_id).await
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
    on_progress: Channel<u64>,
) -> Result<String, UiError> {
    ensure_main_window(&window)?;
    chats::message_file(&tg, slot.as_deref(), peer_id, message_id, |bytes| {
        let _ = on_progress.send(bytes);
    })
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
) -> Result<bool, UiError> {
    ensure_main_window(&window)?;
    let slot = match slot {
        Some(slot) => slot,
        None => tg.active_slot_name().await,
    };
    Ok(tg.cancel_download(&slot, peer_id, message_id))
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

/// Saves the attachment to the user's Downloads folder and returns its path.
#[tauri::command]
pub async fn save_file(
    window: tauri::Window,
    app: tauri::AppHandle,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
) -> Result<String, UiError> {
    ensure_main_window(&window)?;
    let dir = app
        .path()
        .download_dir()
        .map_err(|err| UiError::new("NO_DOWNLOADS_DIR", err.to_string()))?;
    chats::save_file(&tg, slot.as_deref(), peer_id, message_id, dir).await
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
pub async fn peer_info(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
) -> Result<PeerInfo, UiError> {
    ensure_main_window(&window)?;
    chats::peer_info(&tg, slot.as_deref(), peer_id).await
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

/// Privacy switches (ghost mode, anti-delete); all off until the user opts in.
#[tauri::command]
pub fn get_settings(
    window: tauri::Window,
    tg: State<'_, Telegram>,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    Ok(tg.settings.get())
}

#[tauri::command]
pub fn set_setting(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    key: String,
    value: bool,
) -> Result<AppSettings, UiError> {
    ensure_main_window(&window)?;
    tg.settings.set(&key, value)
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
    tg.reconnect_all().await;
    Ok(settings)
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
    chats::with_db(&handles.db, |conn| {
        crate::store::chats::read_receipts(conn, peer_id, limit.clamp(1, 500))
    })
}

/// AyuMode last-seen: the last recorded online status of a peer.
fn contact_last_seen_from(
    db: &crate::store::Db,
    peer_id: i64,
) -> Result<Option<crate::store::chats::LastSeen>, UiError> {
    chats::with_db(db, |conn| crate::store::chats::last_seen_checked(conn, peer_id))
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
    contact_last_seen_from(&handles.db, peer_id)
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
    chats::with_db(&handles.db, |conn| {
        crate::store::chats::load_revisions(conn, peer_id, message_id)
    })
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
    chats::with_db(&handles.db, |conn| {
        let mut row = crate::store::chats::get_message_checked(conn, peer_id, message_id)?;
        // A reply quote draws only the snippet: drop the fat base64 placeholder
        // before the row is serialized into the IPC payload. The message list
        // (cached_history) keeps its stripped placeholder.
        if let Some(row) = row.as_mut() {
            row.stripped = None;
        }
        Ok(row)
    })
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
    tg.set_device_fingerprint(&device_model, &system_version, &app_version)
        .await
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
) -> Done {
    ensure_main_window(&window)?;
    cleaner::cleaner_purge_own(&tg, slot.as_deref(), peer_id, revoke, on_progress).await
}

/// Cancels an active `cleaner_purge_own` run.
#[tauri::command]
pub fn cleaner_cancel(window: tauri::Window) -> Done {
    ensure_main_window(&window)?;
    cleaner::cleaner_cancel();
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
) -> Result<RoundVideoReport, String> {
    ensure_main_window(&window).map_err(|e| e.message)?;
    round_inspect::inspect_round_video(&tg, slot.as_deref(), peer_id, message_id).await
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
) -> Result<AddLocalChannelResult, UiError> {
    ensure_main_window(&window)?;
    local_channels::add_local_channel(&tg, slot.as_deref(), &username_or_link).await
}

#[tauri::command]
pub async fn remove_local_channel(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
) -> Done {
    ensure_main_window(&window)?;
    local_channels::remove_local_channel(&tg, slot.as_deref(), peer_id).await
}

#[tauri::command]
pub async fn mark_local_channel_read(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
) -> Done {
    ensure_main_window(&window)?;
    local_channels::mark_local_channel_read(&tg, slot.as_deref(), peer_id).await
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
) -> Result<Option<ApproxActivity>, UiError> {
    ensure_main_window(&window)?;
    let handles = actions::handles_for_action(&tg, slot.as_deref()).await?;
    chats::with_db(&handles.db, |conn| {
        crate::store::chats::approximate_user_activity(conn, user_id)
    })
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
) -> Result<Vec<GroupMemberRow>, UiError> {
    ensure_main_window(&window)?;
    chats::group_members(&tg, slot.as_deref(), peer_id, limit).await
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

/// Validates that an external URL uses an allowed scheme (`http`, `https`,
/// `mailto`, `tel`, `tg`) and contains no whitespace, control characters,
/// quotes/backslashes/angle brackets, or empty/dot HTTP(S) hosts.
pub fn validate_external_url_scheme(raw: &str) -> Result<String, UiError> {
    const MAX_EXTERNAL_URL_CHARS: usize = 8192;
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_EXTERNAL_URL_CHARS
        || trimmed.chars().any(|c| {
            c.is_whitespace() || c.is_control() || matches!(c, '"' | '\\' | '<' | '>')
        })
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
pub fn open_checked_external_url(
    window: tauri::Window,
    app: tauri::AppHandle,
    url: String,
) -> Done {
    ensure_main_window(&window)?;
    let checked = validate_external_url_scheme(&url)?;
    tauri_plugin_opener::OpenerExt::opener(&app)
        .open_url(checked, None::<&str>)
        .map_err(|e| UiError::new("OPEN_URL_FAILED", e.to_string()))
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
pub fn scam_registry_lookup(
    window: tauri::Window,
    registry: State<'_, ScamRegistry>,
    user_id: String,
) -> Result<Option<ScamRegistryMatch>, UiError> {
    ensure_main_window(&window)?;
    registry.lookup(&user_id, scam_registry::current_unix_sec())
}

#[tauri::command]
pub fn scam_registry_status(
    window: tauri::Window,
    registry: State<'_, ScamRegistry>,
) -> Result<ScamRegistryStatus, UiError> {
    ensure_main_window(&window)?;
    registry.status(scam_registry::current_unix_sec())
}

#[tauri::command]
pub fn scam_registry_clear(
    window: tauri::Window,
    registry: State<'_, ScamRegistry>,
) -> Result<ScamRegistryStatus, UiError> {
    ensure_main_window(&window)?;
    registry.clear()
}

#[tauri::command]
pub fn round_window_open(
    window: tauri::Window,
    app: tauri::AppHandle,
    scale: Option<u32>,
    session: Option<RoundWindowSession>,
) -> Done {
    ensure_main_window(&window)?;
    let target_scale = scale
        .or_else(|| session.as_ref().map(|s| s.scale))
        .unwrap_or(round_window::DEFAULT_SCALE);
    round_window::open_or_update(&app, target_scale)?;
    if let Some(session) = session.as_ref() {
        round_window::emit_session(&app, session)?;
    }
    Ok(())
}

#[tauri::command]
pub fn round_window_update(
    window: tauri::Window,
    app: tauri::AppHandle,
    session: Option<RoundWindowSession>,
    scale: Option<u32>,
) -> Done {
    ensure_main_window(&window)?;
    if let Some(target_scale) = scale {
        round_window::open_or_update(&app, target_scale)?;
    } else if let Some(sess) = session.as_ref() {
        let current_scale = app
            .try_state::<round_window::RoundWindowState>()
            .map(|s| s.geometry().scale);
        if current_scale.is_some_and(|s| s != round_window::clamp_scale(sess.scale))
            && app.get_webview_window(round_window::ROUND_WINDOW_LABEL).is_some()
        {
            round_window::open_or_update(&app, sess.scale)?;
        }
    }
    if let Some(session) = session.as_ref() {
        round_window::emit_session(&app, session)?;
    }
    Ok(())
}

#[tauri::command]
pub fn round_window_close(window: tauri::Window, app: tauri::AppHandle) -> Done {
    ensure_main_window(&window)?;
    round_window::close(&app)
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
