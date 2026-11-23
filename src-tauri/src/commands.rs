//! IPC surface: thin wrappers, all logic lives in the modules they call.
//!
//! The API hash never travels back to the frontend; `save_keys` is the only
//! command that carries it, and only inbound.

use tauri::Manager;
use tauri::State;
use tauri::ipc::Channel;

use crate::actions;
use crate::chats::{self, DialogPage, PeerInfo};
use crate::error::UiError;
use crate::settings::AppSettings;
use crate::store::chats::{DialogRow, MessageRow, Presence};
use crate::tg::{AccountInfo, Telegram, UiState};
use crate::updates::UiEventEnvelope;

type Reply = Result<UiState, UiError>;

/// The accounts on disk with per-account unread; the drawer's list.
#[tauri::command]
pub async fn accounts_list(app: tauri::AppHandle) -> Vec<AccountInfo> {
    // Opening every account's database (pragmas, quick_check) is slow file
    // IO; a sync command would block Tauri's main thread for all of it.
    tauri::async_runtime::spawn_blocking(move || app.state::<Telegram>().accounts_list())
        .await
        .unwrap_or_default()
}

/// Makes `slot` the account every existing command addresses.
#[tauri::command]
pub async fn accounts_switch(tg: State<'_, Telegram>, slot: String) -> Reply {
    tg.accounts_switch(&slot).await
}

/// Starts adding an account: a pending login slot and the login screens.
#[tauri::command]
pub async fn accounts_add(tg: State<'_, Telegram>) -> Reply {
    tg.accounts_add().await
}

/// Abandons the pending login and returns to the active account.
#[tauri::command]
pub async fn accounts_cancel_add(tg: State<'_, Telegram>) -> Reply {
    tg.accounts_cancel_add().await
}

/// Signs `slot` out of the server and erases its local data.
#[tauri::command]
pub async fn accounts_logout(tg: State<'_, Telegram>, slot: String) -> Reply {
    tg.accounts_logout(&slot).await
}

#[tauri::command]
pub async fn get_state(tg: State<'_, Telegram>) -> Reply {
    tg.state().await
}

#[tauri::command]
pub async fn save_keys(tg: State<'_, Telegram>, api_id: i32, api_hash: String) -> Reply {
    tg.save_keys(api_id, &api_hash).await
}

#[tauri::command]
pub async fn clear_keys(tg: State<'_, Telegram>) -> Reply {
    tg.clear_keys().await
}

#[tauri::command]
pub async fn request_code(tg: State<'_, Telegram>, phone: String) -> Reply {
    tg.request_code(&phone).await
}

#[tauri::command]
pub async fn submit_code(tg: State<'_, Telegram>, code: String) -> Reply {
    tg.submit_code(&code).await
}

#[tauri::command]
pub async fn submit_password(tg: State<'_, Telegram>, password: String) -> Reply {
    tg.submit_password(&password).await
}

#[tauri::command]
pub async fn back_to_phone(tg: State<'_, Telegram>) -> Reply {
    tg.back_to_phone().await
}

/// Back to the QR flow from the phone form.
#[tauri::command]
pub async fn login_qr(tg: State<'_, Telegram>) -> Reply {
    tg.login_qr().await
}

/// Replaces the QR code on screen with a fresh token.
#[tauri::command]
pub async fn qr_refresh(tg: State<'_, Telegram>) -> Reply {
    tg.qr_refresh().await
}

/// Whether the QR was scanned yet (the window polls while it shows one).
#[tauri::command]
pub async fn check_qr(tg: State<'_, Telegram>) -> Reply {
    tg.check_qr().await
}

#[tauri::command]
pub async fn sign_out(tg: State<'_, Telegram>) -> Reply {
    tg.sign_out().await
}

#[tauri::command]
pub async fn cached_dialogs(tg: State<'_, Telegram>, slot: Option<String>) -> Result<Vec<DialogRow>, UiError> {
    chats::cached_dialogs(&tg, slot.as_deref()).await
}

#[tauri::command]
pub async fn load_dialogs(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    reset: bool,
) -> Result<DialogPage, UiError> {
    chats::load_dialogs(&tg, slot.as_deref(), reset).await
}

#[tauri::command]
pub async fn cached_history(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    before_id: Option<i32>,
    limit: usize,
) -> Result<Vec<MessageRow>, UiError> {
    chats::cached_history(&tg, slot.as_deref(), peer_id, before_id, limit).await
}

#[tauri::command]
pub async fn history(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    before_id: Option<i32>,
    limit: usize,
) -> Result<Vec<MessageRow>, UiError> {
    chats::history(&tg, slot.as_deref(), peer_id, before_id, limit).await
}

#[tauri::command]
pub async fn send_message(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    text: String,
    reply_to: Option<i32>,
) -> Result<MessageRow, UiError> {
    chats::send_message(&tg, slot.as_deref(), peer_id, &text, reply_to).await
}

type Done = Result<(), UiError>;

/// Sends a file whose bytes are the raw request body; the details travel in
/// headers (names URL-encoded), so no base64 copy of the file is ever made.
#[tauri::command]
pub async fn send_file(
    tg: State<'_, Telegram>,
    request: tauri::ipc::Request<'_>,
) -> Result<MessageRow, UiError> {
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
    tg: State<'_, Telegram>,
    request: tauri::ipc::Request<'_>,
) -> Result<MessageRow, UiError> {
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
pub async fn upload_file(tg: State<'_, Telegram>, request: tauri::ipc::Request<'_>) -> Done {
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
pub async fn stage_file(request: tauri::ipc::Request<'_>) -> Result<u64, UiError> {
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
    tg: State<'_, Telegram>,
    slot: String,
    peer_id: i64,
    items: Vec<actions::AlbumItem>,
    caption: String,
    reply_to: Option<i32>,
) -> Result<Vec<MessageRow>, UiError> {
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
}

/// Unread for the title bar and the tray tooltip. The window's list is the
/// real-time truth for ITS (active) account; the tray shows every account,
/// so the other slots' counters are added from the cache (live handles /
/// light opens, no quick_check). The backend's own recompute (`on_unread`)
/// covers tray-only mode, when no window is attached to send its total.
#[tauri::command]
pub async fn set_unread(app: tauri::AppHandle, unread: u32) {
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
    crate::tray::set_unread(&app, total);
}

/// The chat open in the window (or none), so its messages do not ring.
#[tauri::command]
pub fn set_active_chat(tg: State<'_, Telegram>, peer_id: Option<i64>) {
    tg.set_active_chat(peer_id);
}

#[tauri::command]
pub async fn contacts(tg: State<'_, Telegram>, slot: Option<String>) -> Result<Vec<actions::Contact>, UiError> {
    actions::contacts(&tg, slot.as_deref()).await
}

#[tauri::command]
pub async fn resolve_username(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    username: String,
) -> Result<actions::FoundChat, UiError> {
    actions::resolve_username(&tg, slot.as_deref(), &username).await
}

#[tauri::command]
pub async fn search_chat(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    query: String,
) -> Result<Vec<MessageRow>, UiError> {
    actions::search_chat(&tg, slot.as_deref(), peer_id, &query, 50).await
}

#[tauri::command]
pub async fn search_global(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    query: String,
) -> Result<Vec<actions::FoundMessage>, UiError> {
    actions::search_global(&tg, slot.as_deref(), &query, 30).await
}

#[tauri::command]
pub async fn search_people(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    query: String,
) -> Result<Vec<actions::FoundChat>, UiError> {
    actions::search_people(&tg, slot.as_deref(), &query, 20).await
}

#[tauri::command]
pub async fn cache_size(app: tauri::AppHandle) -> u64 {
    // The tree is resolved under the manager lock (async), the walk itself
    // runs on the blocking pool — never on Tauri's main thread.
    app.state::<Telegram>().cache_size().await
}

#[tauri::command]
pub async fn clear_cache(app: tauri::AppHandle) -> u64 {
    // Deleting thousands of cached files is slow disk IO; the method keeps
    // it on the blocking pool and returns the fresh size.
    app.state::<Telegram>().clear_cache().await
}

#[tauri::command]
pub async fn folders(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    self_id: i64,
) -> Result<Vec<chats::Folder>, UiError> {
    chats::folders(&tg, slot.as_deref(), self_id).await
}

#[tauri::command]
pub async fn set_typing(tg: State<'_, Telegram>, slot: Option<String>, peer_id: i64) -> Done {
    actions::set_typing(&tg, slot.as_deref(), peer_id).await
}

/// Adds or removes this chat's ghost-mode exception for read receipts.
#[tauri::command]
pub async fn ghost_exception(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    on: bool,
) -> Result<(), UiError> {
    actions::toggle_ghost_exception(&tg, slot.as_deref(), peer_id, on).await
}

/// Lists all chats with a ghost-mode exception (read receipts allowed).
#[tauri::command]
pub async fn ghost_exceptions(tg: State<'_, Telegram>, slot: Option<String>) -> Result<Vec<i64>, UiError> {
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
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    on: bool,
) -> Result<(), UiError> {
    actions::toggle_ghost_typing_exception(&tg, slot.as_deref(), peer_id, on).await
}

/// Lists all chats with a ghost-typing exception (typing notices allowed).
#[tauri::command]
pub async fn ghost_typing_exceptions(tg: State<'_, Telegram>, slot: Option<String>) -> Result<Vec<i64>, UiError> {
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
pub async fn pin_dialog(tg: State<'_, Telegram>, slot: Option<String>, peer_id: i64, pinned: bool) -> Done {
    actions::pin_dialog(&tg, slot.as_deref(), peer_id, pinned).await
}

#[tauri::command]
pub async fn mark_unread(tg: State<'_, Telegram>, slot: Option<String>, peer_id: i64, unread: bool) -> Done {
    actions::mark_unread(&tg, slot.as_deref(), peer_id, unread).await
}

#[tauri::command]
pub async fn archive_dialog(tg: State<'_, Telegram>, slot: Option<String>, peer_id: i64, archived: bool) -> Done {
    actions::archive(&tg, slot.as_deref(), peer_id, archived).await
}

#[tauri::command]
pub async fn clear_history(tg: State<'_, Telegram>, slot: Option<String>, peer_id: i64) -> Done {
    actions::clear_history(&tg, slot.as_deref(), peer_id).await
}

#[tauri::command]
pub async fn delete_chat(tg: State<'_, Telegram>, slot: Option<String>, peer_id: i64) -> Done {
    actions::delete_chat(&tg, slot.as_deref(), peer_id).await
}

#[tauri::command]
pub async fn react(tg: State<'_, Telegram>, slot: Option<String>, peer_id: i64, message_id: i32, emoji: String) -> Done {
    actions::react(&tg, slot.as_deref(), peer_id, message_id, &emoji).await
}

#[tauri::command]
pub async fn allowed_reactions(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
) -> Result<Option<Vec<String>>, UiError> {
    actions::allowed_reactions(&tg, slot.as_deref(), peer_id).await
}

#[tauri::command]
pub async fn message_reactions_list(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
) -> Result<Vec<chats::MessageReactionEntry>, UiError> {
    chats::message_reactions_list(&tg, slot.as_deref(), peer_id, message_id).await
}

#[tauri::command]
pub async fn message_read_at(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i64,
) -> Result<Option<i64>, UiError> {
    let handles = crate::actions::handles_for_action(&tg, slot.as_deref()).await?;
    let conn = handles.db.lock().unwrap_or_else(|e| e.into_inner());
    Ok(crate::store::chats::message_read_at(&conn, peer_id, message_id)?)
}

#[tauri::command]
pub async fn message_read_participants(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
) -> Result<Vec<chats::ReadParticipant>, UiError> {
    chats::message_read_participants(&tg, slot.as_deref(), peer_id, message_id).await
}

#[tauri::command]
pub async fn get_discussion_message(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
) -> Result<chats::DiscussionInfo, UiError> {
    chats::get_discussion_message(&tg, slot.as_deref(), peer_id, message_id).await
}

#[tauri::command]
pub async fn get_replies(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    msg_id: i32,
    offset_id: Option<i32>,
    limit: i32,
) -> Result<Vec<crate::store::chats::MessageRow>, UiError> {
    chats::get_replies(&tg, slot.as_deref(), peer_id, msg_id, offset_id, limit).await
}

#[tauri::command]
pub async fn edit_message(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
    text: String,
) -> Result<crate::actions::EditedText, UiError> {
    actions::edit_message(&tg, slot.as_deref(), peer_id, message_id, &text).await
}

#[tauri::command]
pub async fn delete_messages(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    ids: Vec<i32>,
    for_everyone: bool,
) -> Done {
    actions::delete_messages(&tg, slot.as_deref(), peer_id, &ids, for_everyone).await
}

#[tauri::command]
pub async fn pin_message(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
    pinned: bool,
) -> Done {
    actions::pin_message(&tg, slot.as_deref(), peer_id, message_id, pinned).await
}

#[tauri::command]
pub async fn forward_messages(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    from_peer_id: i64,
    ids: Vec<i32>,
    to_peer_id: i64,
    drop_author: bool,
) -> Result<crate::actions::ForwardResult, UiError> {
    actions::forward(&tg, slot.as_deref(), from_peer_id, &ids, to_peer_id, drop_author).await
}

#[tauri::command]
pub async fn mark_read(tg: State<'_, Telegram>, slot: Option<String>, peer_id: i64) -> Result<(), UiError> {
    chats::mark_read(&tg, slot.as_deref(), peer_id).await
}

#[tauri::command]
pub async fn message_image(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
) -> Result<String, UiError> {
    chats::message_image(&tg, slot.as_deref(), peer_id, message_id).await
}

#[tauri::command]
pub async fn custom_emoji(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    id: String,
) -> Result<String, UiError> {
    chats::custom_emoji(&tg, slot.as_deref(), &id).await
}

#[tauri::command]
pub async fn avatar(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    photo_id: String,
) -> Result<String, UiError> {
    chats::avatar(&tg, slot.as_deref(), peer_id, &photo_id).await
}

#[tauri::command]
pub async fn message_file(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
    on_progress: Channel<u64>,
) -> Result<String, UiError> {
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
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
) -> Result<bool, UiError> {
    let slot = match slot {
        Some(slot) => slot,
        None => tg.active_slot_name().await,
    };
    Ok(tg.cancel_download(&slot, peer_id, message_id))
}

#[tauri::command]
pub async fn deleted_media_path(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
) -> Result<String, UiError> {
    chats::deleted_media_path(&tg, slot.as_deref(), peer_id, message_id).await
}

/// Saves the attachment to the user's Downloads folder and returns its path.
#[tauri::command]
pub async fn save_file(
    app: tauri::AppHandle,
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
) -> Result<String, UiError> {
    let dir = app
        .path()
        .download_dir()
        .map_err(|err| UiError::new("NO_DOWNLOADS_DIR", err.to_string()))?;
    chats::save_file(&tg, slot.as_deref(), peer_id, message_id, dir).await
}

#[tauri::command]
pub async fn shared_media(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    kind: String,
    before_id: Option<i32>,
    limit: usize,
) -> Result<Vec<MessageRow>, UiError> {
    chats::shared_media(&tg, slot.as_deref(), peer_id, &kind, before_id, limit).await
}

#[tauri::command]
pub async fn set_muted(tg: State<'_, Telegram>, slot: Option<String>, peer_id: i64, muted: bool) -> Result<(), UiError> {
    chats::set_muted(&tg, slot.as_deref(), peer_id, muted).await
}

#[tauri::command]
pub async fn peer_presence(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
) -> Result<Option<Presence>, UiError> {
    chats::peer_presence(&tg, slot.as_deref(), peer_id).await
}

#[tauri::command]
pub async fn peer_info(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
) -> Result<PeerInfo, UiError> {
    chats::peer_info(&tg, slot.as_deref(), peer_id).await
}

/// Points the live event stream at this window. Called once per page load.
/// Every account's sink writes its tagged batches into the one channel.
#[tauri::command]
pub async fn subscribe(
    tg: State<'_, Telegram>,
    on_event: Channel<Vec<UiEventEnvelope>>,
) -> Result<(), UiError> {
    tg.attach_ui(on_event).await;
    Ok(())
}

// `async` keeps the process snapshot off the main (UI) thread.

/// Privacy switches (ghost mode, anti-delete); all off until the user opts in.
#[tauri::command]
pub fn get_settings(tg: State<'_, Telegram>) -> AppSettings {
    tg.settings.get()
}

#[tauri::command]
pub fn set_setting(tg: State<'_, Telegram>, key: String, value: bool) -> Result<AppSettings, UiError> {
    tg.settings.set(&key, value)
}

/// Sets the Socks5 proxy (`host:port`, `socks5://host:port` or empty to
/// clear) and reconnects every account through it right away.
#[tauri::command]
pub async fn set_proxy(tg: State<'_, Telegram>, url: String) -> Result<AppSettings, UiError> {
    let settings = tg.settings.set_proxy_url(&url)?;
    tg.reconnect_all().await;
    Ok(settings)
}

/// AyuMode spy: when the other side read our messages in this chat,
/// newest first. Local-only history, capped per peer.
#[tauri::command]
pub async fn chat_receipts(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    limit: usize,
) -> Result<Vec<crate::store::chats::ReadReceipt>, UiError> {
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
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
) -> Result<Option<crate::store::chats::LastSeen>, UiError> {
    let handles = actions::handles_for_action(&tg, slot.as_deref()).await?;
    contact_last_seen_from(&handles.db, peer_id)
}

/// AyuMode edit history: the archived previous versions of a message,
/// newest first. Local-only; empty when nothing was archived.
#[tauri::command]
pub async fn message_revisions(
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
) -> Result<Vec<crate::store::chats::Revision>, UiError> {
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
    tg: State<'_, Telegram>,
    slot: Option<String>,
    peer_id: i64,
    message_id: i32,
) -> Result<Option<crate::store::chats::MessageRow>, UiError> {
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
    tg: State<'_, Telegram>,
    slot: String,
    peer_id: i64,
    message_id: i32,
) -> Result<Option<String>, UiError> {
    chats::burn_ephemeral(&tg, &slot, peer_id, message_id).await
}

/// Votes in a poll; `options` are base64 option bytes from the payload.
#[tauri::command]
pub async fn send_vote(
    tg: State<'_, Telegram>,
    slot: String,
    peer_id: i64,
    message_id: i32,
    options: Vec<String>,
) -> Done {
    actions::send_vote(&tg, &slot, peer_id, message_id, options).await
}
