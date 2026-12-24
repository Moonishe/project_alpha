//! Local cache of the dialog list and message history.
//!
//! The cache exists so a chat opens instantly; Telegram stays the source of
//! truth. Whatever the server no longer returns is removed here as well.

use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

/// One row of the chat list. `id` is the Bot-API style dialog ID, which is
/// unique across users, groups and channels.
#[derive(Clone, Debug, PartialEq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DialogRow {
    pub id: i64,
    // Closed value set (see `peer_summary` in chats.rs); the union keeps the
    // frontend's exhaustive switches typed instead of a bare string.
    #[ts(type = "\"user\" | \"saved\" | \"group\" | \"channel\"")]
    pub kind: String,
    pub title: String,
    pub last_text: String,
    pub last_date: i64,
    pub last_outgoing: bool,
    /// ID of the last message, to tell whether an own one was read.
    pub last_id: i32,
    /// Origin for account-side preview visibility. Older caches may lack it.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_sender_id: Option<i64>,
    #[serde(skip)]
    #[ts(skip)]
    pub last_reply_to_id: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_reply_sender_id: Option<i64>,
    pub unread: i32,
    /// Manual "mark as unread" badge synced from Telegram (`Dialog.unread_mark` / `UpdateDialogUnreadMark`).
    #[serde(default)]
    #[ts(optional = nullable)]
    pub unread_mark: bool,
    pub pinned: bool,
    /// True when this dialog is pinned on Telegram's server (kept separately from `local_pin_order`
    /// so unlimited-pins mode shows both server and local pins and unpins by source).
    #[serde(default)]
    #[ts(optional = nullable)]
    pub server_pinned: bool,
    /// Telegram server pin rank (ascending; lower = closer to top). Kept separate
    /// from `local_pin_order` so server pins stay in Telegram order in unlimited mode (#011).
    #[serde(default)]
    #[ts(optional = nullable)]
    pub server_pin_order: i32,
    /// Device-only pin order (unlimitedPins mode): 0 = not locally pinned.
    /// The newest pin carries the highest number; the pinned block sorts
    /// by it descending. Server resyncs never produce it.
    #[serde(default)]
    pub local_pin_order: i32,
    /// Lives in the Archive folder rather than the main list.
    pub archived: bool,
    /// Profile photo ID, as a string: it does not fit a JavaScript number.
    pub photo_id: Option<String>,
    /// Own messages up to this ID have been read by the other side.
    pub read_outbox: i32,
    /// Incoming messages up to this ID have been read on this or another device (cache-internal).
    #[serde(skip)]
    #[ts(skip)]
    pub read_inbox_max_id: i32,
    /// Reactions to own messages not seen yet.
    pub unread_reactions: i32,
    /// Notifications are off for this chat.
    pub muted: bool,
    /// Unix timestamp until which notifications are muted (0 = not muted; cache-internal).
    #[serde(skip)]
    #[ts(skip)]
    pub mute_until: i64,
    /// A private chat with someone in the user's contacts.
    pub contact: bool,
    /// A private chat with a bot.
    pub bot: bool,
    /// Online status of a private chat's user. Changes too often to be worth
    /// caching, so rows loaded from disk have none.
    pub presence: Option<Presence>,
}

/// What Telegram reveals about when a user was last online.
#[derive(Clone, Debug, PartialEq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Presence {
    /// "online", "offline", "recently", "week", "month" or "hidden".
    // Closed value set (see `presence_of` in chats.rs).
    #[ts(type = "\"online\" | \"offline\" | \"recently\" | \"week\" | \"month\" | \"hidden\"")]
    pub kind: &'static str,
    /// Unix time: until when "online" holds, or when "offline" began.
    pub at: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct MessageRow {
    pub id: i32,
    pub peer_id: i64,
    pub sender_id: Option<i64>,
    pub sender_name: String,
    pub date: i64,
    pub text: String,
    /// "text", or what stands in for content the client does not render yet.
    pub kind: String,
    pub outgoing: bool,
    pub edited: bool,
    /// Server edit timestamp (unix seconds), kept cache-internal for monotonic edit ordering.
    #[serde(skip)]
    #[ts(skip)]
    pub edit_date: Option<i64>,
    /// Size of the picture `message_image` can fetch; 0 when there is none.
    pub image_w: i32,
    pub image_h: i32,
    pub file_name: String,
    pub file_size: i64,
    /// The full file can be fetched with `message_file` and played or shown.
    pub playable: bool,
    /// Seconds of audio or video; 0 when not known.
    pub duration: i32,
    /// Messages sharing this value form one album.
    pub grouped_id: Option<String>,
    pub reactions: Vec<Reaction>,
    /// The message this one answers, in the same chat.
    pub reply_to_id: Option<i32>,
    /// Formatting and links inside `text` (offsets in UTF-16 units, as in
    /// JavaScript strings).
    pub entities: Vec<Entity>,
    /// The link preview under the text.
    pub web: Option<WebPreview>,
    /// True when Telegram deleted this message but anti-delete kept it.
    /// Default so old IPC payloads without the field still deserialize.
    #[serde(default)]
    pub deleted: bool,
    /// Unix time when the deletion was observed locally.
    #[serde(default)]
    pub deleted_at: Option<i64>,
    /// Path the media file was preserved to before the message was deleted.
    #[serde(default)]
    pub media_path: Option<String>,
    /// Stable Telegram attachment identity, only used by the local media cache.
    #[serde(skip)]
    #[ts(skip)]
    pub media_identity: Option<String>,
    /// Self-destructing (TTL / view-once) media. Default so older IPC payloads
    /// without the field still deserialize.
    #[serde(default)]
    // Optional on the wire: old rows predate the field (serde default fills it).
    #[ts(optional = nullable)]
    pub ephemeral: bool,
    /// Base64 of Telegram's stripped thumbnail (instant blurry placeholder).
    #[serde(default)]
    // Optional on the wire: old rows predate the field; null when absent.
    #[ts(optional = nullable)]
    pub stripped: Option<String>,
    /// Whose message this one forwards ("Переслано от …"); "" when not
    /// forwarded or the source hid its name (the UI shows a generic header).
    #[serde(default)]
    // Optional on the wire: old rows predate the field.
    #[ts(optional = nullable)]
    pub fwd_name: String,
    /// Original date of the forwarded message; 0 when unknown.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub fwd_date: i64,
    /// Poll/quiz payload when `kind` is "poll"; stored as poll_json.
    #[serde(default)]
    // Optional on the wire: old rows predate the field; null when absent.
    #[ts(optional = nullable)]
    pub poll: Option<PollData>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub comments: bool,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub replies_count: i32,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub invert_media: bool,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub forwards: i32,
    /// Inline bot keyboard rows attached to the message, stored as reply_markup_json.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub inline_keyboard: Option<Vec<Vec<InlineButton>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub(crate) rich_content: Option<crate::rich_message::RichMessage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub export_protected: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub topic_id: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub service: Option<crate::service::ServiceAction>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub media_spoiler: bool,
    /// Structured checklist payload when `kind` is "todo"; stored as todo_json.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub todo: Option<TodoData>,
}

/// One inline keyboard button under a bot message.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct InlineButton {
    pub text: String,
    /// "callback", "url", "webApp", "switchInline", "copy", or "other".
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub data: Option<String>,
}

/// One locally pinned message in a chat (device-only, unlimited).
#[derive(Clone, Debug, PartialEq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct LocalMessagePin {
    pub peer_id: i64,
    pub message_id: i32,
    pub pinned_at: i64,
    pub message: Option<MessageRow>,
}

/// Compact reply/quote preview for a message in the local cache: carries only
/// the header/snippet columns needed to render a quote bar without loading
/// entities, reactions, web previews, or poll payloads.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct QuotePreview {
    pub id: i32,
    pub sender_id: Option<i64>,
    pub sender_name: String,
    pub outgoing: bool,
    pub text: String,
    pub kind: String,
    pub deleted: bool,
}

/// One answer of a poll, with its live result counters.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PollAnswer {
    pub text: String,
    /// The option bytes, base64-encoded for the TS boundary (voting sends
    /// them back verbatim).
    pub option: String,
    pub voters: i32,
    /// The signed-in user voted for this answer.
    pub chosen: bool,
    /// Quiz: this is the correct answer.
    pub correct: bool,
}

/// One item of a Telegram checklist (`messageMediaToDo`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TodoItemData {
    pub id: i32,
    pub text: String,
    #[serde(default)]
    pub entities: Vec<Entity>,
    pub completed: bool,
}

/// Structured Telegram checklist payload (`messageMediaToDo`), preserving
/// formatting and spoiler entities in title and items without text parsing.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TodoData {
    pub title: String,
    #[serde(default)]
    pub title_entities: Vec<Entity>,
    pub items: Vec<TodoItemData>,
}

/// A poll or quiz and its current results, as the window renders it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PollData {
    pub poll_id: i64,
    pub question: String,
    pub answers: Vec<PollAnswer>,
    pub total_voters: i32,
    pub closed: bool,
    pub public_voters: bool,
    pub multiple_choice: bool,
    pub quiz: bool,
    /// Results stay hidden until the poll closes (creators excepted).
    pub hide_results_until_close: bool,
    /// The signed-in user created this poll.
    pub creator: bool,
    /// The server sent a non-empty results list.
    pub has_results: bool,
    /// Quiz explanation, shown once the results are visible.
    pub solution: String,
}

/// One span of formatting or a link inside a message text.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Entity {
    /// "bold", "italic", "underline", "strike", "code", "pre", "spoiler",
    /// "quote", "url", "textUrl", "mention", "mentionName", "hashtag",
    /// "email", "phone", "command".
    pub kind: String,
    pub offset: i32,
    pub length: i32,
    /// URL, mention user ID, custom emoji document ID, or fenced-code language (pre).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    // Skipped (not null) when absent, so the wire type is `string`, optional.
    #[ts(optional)]
    pub target: Option<String>,
}

/// Masks non-whitespace characters covered by `"spoiler"` entities (UTF-16
/// offsets, overflow-safe `i64` intervals) with `'•'` so previews and desktop
/// notifications never leak spoiler text.
pub(crate) fn mask_spoiler_text(text: &str, entities: &[Entity]) -> String {
    let ranges: Vec<(i64, i64)> = entities
        .iter()
        .filter(|e| e.kind == "spoiler" && e.length > 0)
        .map(|e| {
            let start = i64::from(e.offset);
            let end = start.saturating_add(i64::from(e.length));
            (start, end)
        })
        .collect();
    if ranges.is_empty() {
        return text.to_owned();
    }
    let mut out = String::with_capacity(text.len());
    let mut utf16_pos: i64 = 0;
    for ch in text.chars() {
        let next_pos = utf16_pos.saturating_add(ch.len_utf16() as i64);
        let in_spoiler = ranges
            .iter()
            .any(|&(start, end)| utf16_pos < end && next_pos > start);
        if in_spoiler && !ch.is_whitespace() {
            out.push('•');
        } else {
            out.push(ch);
        }
        utf16_pos = next_pos;
    }
    out
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct WebPreview {
    pub url: String,
    pub site: String,
    pub title: String,
    pub description: String,
}

/// One recent reactor on a message, when Telegram provides `recent_reactions`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ReactionPeer {
    pub peer_id: i64,
    pub date: i64,
}

/// One reaction under a message, as Telegram counts it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Reaction {
    /// The emoji, or "" for a custom (premium) emoji the client cannot draw.
    pub emoji: String,
    pub count: i32,
    /// The user's own reaction.
    pub mine: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional = nullable)]
    pub recent: Vec<ReactionPeer>,
}

/// Both tables are caches, so a layout change simply recreates them and the
/// rows are fetched again.
pub const SCHEMA: &str = "
    DROP TABLE IF EXISTS dialogs;
    DROP TABLE IF EXISTS messages;
    CREATE TABLE dialogs (
        position INTEGER PRIMARY KEY,
        peer_id INTEGER NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        last_text TEXT NOT NULL,
        last_date INTEGER NOT NULL,
        last_outgoing INTEGER NOT NULL,
        unread INTEGER NOT NULL,
        pinned INTEGER NOT NULL,
        archived INTEGER NOT NULL,
        photo_id TEXT,
        read_outbox INTEGER NOT NULL,
        unread_reactions INTEGER NOT NULL,
        last_id INTEGER NOT NULL,
        muted INTEGER NOT NULL,
        contact INTEGER NOT NULL,
        bot INTEGER NOT NULL,
        unread_mark INTEGER NOT NULL DEFAULT 0,
        read_inbox_max_id INTEGER NOT NULL DEFAULT 0,
        live_rev INTEGER NOT NULL DEFAULT 0,
        mute_until INTEGER NOT NULL DEFAULT 0,
        server_pinned INTEGER NOT NULL DEFAULT 0,
        server_pin_order INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS peer_export_policy (
        peer_id INTEGER PRIMARY KEY,
        protected INTEGER NOT NULL
    );
    CREATE TABLE messages (
        peer_id INTEGER NOT NULL,
        id INTEGER NOT NULL,
        sender_id INTEGER,
        sender_name TEXT NOT NULL,
        date INTEGER NOT NULL,
        text TEXT NOT NULL,
        kind TEXT NOT NULL,
        outgoing INTEGER NOT NULL,
        edited INTEGER NOT NULL,
        image_w INTEGER NOT NULL,
        image_h INTEGER NOT NULL,
        file_name TEXT NOT NULL,
        file_size INTEGER NOT NULL,
        playable INTEGER NOT NULL,
        grouped_id TEXT,
        reactions TEXT NOT NULL,
        reply_to_id INTEGER,
        entities TEXT NOT NULL,
        web TEXT,
        duration INTEGER NOT NULL,
        ephemeral INTEGER NOT NULL DEFAULT 0,
        comments INTEGER NOT NULL DEFAULT 0,
        replies_count INTEGER NOT NULL DEFAULT 0,
        invert_media INTEGER NOT NULL DEFAULT 0,
        forwards INTEGER NOT NULL DEFAULT 0,
        reply_markup_json TEXT,
        rich_content_json TEXT,
        service_json TEXT,
        media_spoiler INTEGER NOT NULL DEFAULT 0,
        export_protected INTEGER,
        topic_id INTEGER,
        edit_date INTEGER,
        local_rev INTEGER NOT NULL DEFAULT 0,
        media_identity TEXT,
        todo_json TEXT,
        PRIMARY KEY (peer_id, id)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS message_tombstones (
        peer_id INTEGER NOT NULL,
        message_id INTEGER NOT NULL,
        deleted_at INTEGER NOT NULL,
        keep_locally INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (peer_id, message_id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS local_channels (
        peer_id INTEGER PRIMARY KEY,
        access_hash INTEGER NOT NULL,
        username TEXT NOT NULL,
        title TEXT NOT NULL,
        photo_id INTEGER,
        last_msg_id INTEGER NOT NULL DEFAULT 0,
        unread_count INTEGER NOT NULL DEFAULT 0,
        last_text TEXT NOT NULL DEFAULT '',
        last_date INTEGER NOT NULL DEFAULT 0,
        added_at INTEGER NOT NULL,
        catchup_head_id INTEGER NOT NULL DEFAULT 0,
        catchup_floor_id INTEGER NOT NULL DEFAULT 0,
        initial_synced INTEGER NOT NULL DEFAULT 0,
        subscription_id BLOB NOT NULL DEFAULT X'');";

/// First position of the range where removed rows are parked during a full
/// resync. Incoming live dialogs fill positions densely from 0, and
/// `position` is the primary key: without the reserve a live dialog landing
/// on a removed row's position would displace the locally kept row.
const REMOVED_POSITION_BASE: i64 = 1_000_000_000;

/// Runs a dialog row and its durable side tables atomically both for a
/// standalone command and inside the update engine's outer batch transaction.
/// `Connection::transaction` needs `&mut`, which batch replay deliberately
/// does not have; the autocommit check provides the same boundary dynamically.
fn atomic_write<T>(
    conn: &Connection,
    write: impl FnOnce(&Connection) -> rusqlite::Result<T>,
) -> rusqlite::Result<T> {
    if !conn.is_autocommit() {
        return write(conn);
    }
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
    let result = write(&tx)?;
    tx.commit()?;
    Ok(result)
}

/// Moves every `removed = 1` row into the reserved position range, keeping
/// their relative order (by current position).
fn park_removed_rows(conn: &Connection) -> rusqlite::Result<()> {
    let positions: Vec<i64> = {
        let mut stmt =
            conn.prepare("SELECT position FROM dialogs WHERE removed = 1 ORDER BY position DESC")?;
        let rows = stmt.query_map([], |row| row.get(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let count = positions.len();
    if count == 0 {
        return Ok(());
    }
    // Two-phase: lift EVERY removed row above any occupied position first,
    // then compact into the reserved range. A direct move assumes the range
    // is dense — a hole (an interrupted resync plus a forgotten removed chat)
    // would land a move on an unmoved row and fail the UNIQUE constraint,
    // permanently breaking every later full resync.
    let max_pos: i64 = conn.query_row(
        "SELECT COALESCE(MAX(position), 0) FROM dialogs",
        [],
        |row| row.get(0),
    )?;
    let staging = max_pos.max(REMOVED_POSITION_BASE) + count as i64 + 1;
    for (index, old) in positions.iter().enumerate() {
        conn.execute(
            "UPDATE dialogs SET position = ?2 WHERE position = ?1",
            params![*old, staging + index as i64],
        )?;
    }
    // Highest old position first → highest reserved slot: relative order kept.
    for index in 0..count {
        let target = REMOVED_POSITION_BASE + (count - 1 - index) as i64;
        conn.execute(
            "UPDATE dialogs SET position = ?2 WHERE position = ?1",
            params![staging + index as i64, target],
        )?;
    }
    Ok(())
}

/// Moves the parked removed rows back into the tail of the list: positions
/// right after the `live_count` live ones, in their parked order, so the
/// arrangement stays stable. This is a separate function rather than a
/// `done` flag on `save_dialogs` because one call of it stores exactly one
/// page and never sees the end of the server's list — only the caller knows
/// `done`, and only after the last page is saved is the live count final.
#[cfg(test)]
pub fn finalize_removed_positions(
    conn: &mut Connection,
    live_count: usize,
) -> rusqlite::Result<()> {
    let tx = conn.transaction()?;
    let parked: Vec<i64> = {
        let mut stmt = tx.prepare(
            "SELECT position FROM dialogs WHERE removed = 1 AND position >= ?1 ORDER BY position",
        )?;
        let rows = stmt.query_map([REMOVED_POSITION_BASE], |row| row.get(0))?;
        rows.collect::<rusqlite::Result<Vec<i64>>>()?
    };
    for (offset, old) in parked.iter().enumerate() {
        // The survivors are kept chats: archived, quiet, behind the live
        // list. Zeroing unread here (not at the provisional mark) keeps an
        // interrupted resync from silencing chats the server still returns.
        tx.execute(
            "UPDATE dialogs SET position = ?2, archived = 1, unread = 0, unread_mark = 0,
                unread_reactions = 0, pinned = 0, local_pin_order = 0 WHERE position = ?1",
            params![*old, live_count as i64 + offset as i64],
        )?;
    }
    // Removed chats carry no local pins or ghost markers into their kept
    // state — clear the durable side rows too, or a later unlimited-mode
    // resync would re-pin them.
    tx.execute(
        "DELETE FROM local_pins WHERE peer_id IN (SELECT peer_id FROM dialogs WHERE removed = 1)",
        [],
    )?;
    tx.execute(
        "DELETE FROM ghost_read_peers WHERE peer_id IN (SELECT peer_id FROM dialogs WHERE removed = 1)",
        [],
    )?;
    tx.commit()
}

/// Stores one page of the dialog list. `start` is the position of the first
/// row; a page starting at 0 replaces the whole cached list. With
/// `preserve_removed` (chat caching) such a full replacement provisionally
/// marks every row `removed = 1`: the server's complete list is the truth
/// about what still exists, so whatever it does not return is kept locally
/// as a removed chat, while returned rows reset to `removed = 0` through the
/// named-column upsert. Survivors are parked in a reserved position range
/// and moved to the list's tail by `finalize_removed_positions` once the
/// resync has seen its last page.
#[cfg(test)]
pub fn save_dialogs(
    conn: &mut Connection,
    start: usize,
    rows: &[DialogRow],
    preserve_removed: bool,
) -> rusqlite::Result<()> {
    save_dialogs_with_pins(conn, start, rows, preserve_removed, false)
}

fn dialog_position(conn: &Connection, peer_id: i64) -> rusqlite::Result<Option<i64>> {
    conn.prepare_cached("SELECT position FROM dialogs WHERE peer_id = ?1")?
        .query_row([peer_id], |row| row.get(0))
        .optional()
}

fn dialog_at_position(conn: &Connection, position: i64) -> rusqlite::Result<Option<i64>> {
    conn.prepare_cached("SELECT peer_id FROM dialogs WHERE position = ?1")?
        .query_row([position], |row| row.get(0))
        .optional()
}

fn first_free_dialog_position(conn: &Connection) -> rusqlite::Result<i64> {
    // One indexed MAX probe below the parked-removed range instead of walking
    // position 0,1,2...: the highest live position + 1 is free by definition.
    conn.prepare_cached("SELECT COALESCE(MAX(position) + 1, 0) FROM dialogs WHERE position < ?1")?
        .query_row([REMOVED_POSITION_BASE], |row| row.get(0))
}

/// Snapshot of every dialog's current `live_rev` captured BEFORE fetching a server page/generation.
/// Pages and final reconciliation compare `dialogs.live_rev` against this fence so unchanged dialogs
/// refresh cleanly from the server (#014) while concurrent live updates/new dialogs are never clobbered.
/// A missing peer and an unchanged peer both have revision zero. Keep just
/// the nonzero revisions across the network request and between pages.
pub fn dialog_live_revs(
    conn: &Connection,
) -> rusqlite::Result<std::collections::HashMap<i64, i64>> {
    let mut stmt =
        conn.prepare_cached("SELECT peer_id, live_rev FROM dialogs WHERE live_rev != 0")?;
    stmt.query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)))?
        .collect()
}

/// Ensures a brand-new conversation receiving its first live message has a minimal row in `dialogs`
/// inside the same transaction (#029), so offline cache, previews, and tray unread see it immediately.
pub fn ensure_live_dialog_inner(
    conn: &Connection,
    peer_id: i64,
    kind: &str,
    title: &str,
    photo_id: Option<&str>,
    message_id: i32,
) -> rusqlite::Result<()> {
    if dialog_position(conn, peer_id)?.is_some() {
        return Ok(());
    }
    let pos = first_free_dialog_position(conn)?;
    let kind_val = if kind.is_empty() {
        if peer_id < 0 { "group" } else { "user" }
    } else {
        kind
    };
    // Only the committed, still-live message can introduce a dialog. A late
    // delivery may have been suppressed or stored as a retained deletion.
    let Some(masked_text) = conn
        .prepare_cached(
            "SELECT text, entities FROM messages WHERE peer_id = ?1 AND id = ?2 AND deleted = 0",
        )?
        .query_row(params![peer_id, message_id], |row| {
            let raw_text = row_str(row, 0)?;
            Ok(mask_cached_preview(raw_text, row_str(row, 1)?))
        })
        .optional()?
    else {
        return Ok(());
    };
    let read_outbox = read_outbox_floor(conn, peer_id)?;
    conn.prepare_cached(
        "INSERT OR IGNORE INTO dialogs
            (position, peer_id, kind, title, last_text, last_date, last_outgoing,
             unread, unread_mark, pinned, server_pinned, server_pin_order, archived,
             photo_id, read_outbox, read_inbox_max_id, unread_reactions,
             last_id, muted, mute_until, contact, bot, last_sender_id, last_reply_to_id,
             removed, ghost_read, local_pin_order, live_rev)
         SELECT ?1, ?2, ?3, CASE WHEN ?4 = '' AND ?2 > 0 THEN sender_name ELSE ?4 END,
                ?7, date, outgoing, 0, 0, 0, 0, 0, 0, ?5, ?8, 0, 0,
                id, 0, 0, 0, 0, sender_id, reply_to_id, 0, 0, 0, 1
         FROM messages WHERE peer_id = ?2 AND id = ?6 AND deleted = 0",
    )?
    .execute(params![
        pos,
        peer_id,
        kind_val,
        title,
        photo_id,
        message_id,
        masked_text,
        read_outbox
    ])?;
    Ok(())
}

/// Updates a dialog's manual `unread_mark` flag (UpdateDialogUnreadMark, #017).
pub fn set_unread_mark(conn: &Connection, peer_id: i64, unread_mark: bool) -> rusqlite::Result<()> {
    conn.prepare_cached(
        "UPDATE dialogs SET unread_mark = ?2, live_rev = live_rev + 1 WHERE peer_id = ?1",
    )?
    .execute(params![peer_id, unread_mark])?;
    Ok(())
}

/// Updates a dialog's archived flag (UpdateFolderPeers, #021).
pub fn set_dialog_archived(
    conn: &Connection,
    peer_id: i64,
    archived: bool,
) -> rusqlite::Result<()> {
    // Telegram folder changes only apply to live dialogs. Kept copies stay archived.
    conn.prepare_cached(
        "UPDATE dialogs SET archived = ?2, live_rev = live_rev + 1 WHERE peer_id = ?1 AND removed = 0",
    )?
    .execute(params![peer_id, archived])?;
    Ok(())
}

/// Account-wide default mute expiration timestamps from Telegram's NotifyUsers/NotifyChats/NotifyBroadcasts.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct DefaultNotifyMutes {
    pub users: i64,
    pub chats: i64,
    pub broadcasts: i64,
}

impl DefaultNotifyMutes {
    pub fn for_kind(&self, kind: &str) -> i64 {
        match kind {
            "user" | "bot" | "saved" => self.users,
            "group" => self.chats,
            "channel" => self.broadcasts,
            _ => 0,
        }
    }
}

/// Persists an account-wide default notification mute timestamp lazily (no schema migration required).
pub fn set_default_notify_mute(
    conn: &Connection,
    scope: &str,
    mute_until: i64,
) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS default_notify_mutes (
            scope TEXT PRIMARY KEY,
            mute_until INTEGER NOT NULL
        );",
    )?;
    conn.prepare_cached(
        "INSERT INTO default_notify_mutes (scope, mute_until) VALUES (?1, ?2)
         ON CONFLICT(scope) DO UPDATE SET mute_until = excluded.mute_until",
    )?
    .execute(params![scope, mute_until.max(0)])?;
    Ok(())
}

/// Reads cached account-wide default mute timestamps; returns zeros if the table does not exist yet.
pub fn default_notify_mutes(conn: &Connection) -> DefaultNotifyMutes {
    let mut out = DefaultNotifyMutes::default();
    let Ok(mut stmt) = conn.prepare_cached("SELECT scope, mute_until FROM default_notify_mutes")
    else {
        return out;
    };
    let Ok(rows) =
        stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)))
    else {
        return out;
    };
    for row in rows.flatten() {
        match row.0.as_str() {
            "users" => out.users = row.1.max(0),
            "chats" => out.chats = row.1.max(0),
            "broadcasts" => out.broadcasts = row.1.max(0),
            _ => {}
        }
    }
    out
}

/// Looks up a dialog's kind (`"user"`, `"group"`, `"channel"`, ...).
pub fn dialog_kind(conn: &Connection, peer_id: i64) -> Option<String> {
    conn.prepare_cached("SELECT kind FROM dialogs WHERE peer_id = ?1")
        .ok()?
        .query_row(params![peer_id], |row| row.get::<_, String>(0))
        .ok()
}

/// Updates a dialog's notification mute expiration timestamp (UpdateNotifySettings, #022/#081).
pub fn set_dialog_mute_until(
    conn: &Connection,
    peer_id: i64,
    mute_until: i64,
) -> rusqlite::Result<()> {
    let now = unix_now();
    let muted = mute_until > now;
    conn.prepare_cached(
        "UPDATE dialogs SET muted = ?2, mute_until = ?3, live_rev = live_rev + 1 WHERE peer_id = ?1",
    )?
    .execute(params![peer_id, muted, mute_until.max(0)])?;
    Ok(())
}

/// Bulk lookup of `(archived, muted)` dialog flags for live message events,
/// including kept/archived `removed = 1` rows so archived muted peers never leak.
pub fn dialog_message_meta(
    conn: &Connection,
    peer_ids: &[i64],
) -> rusqlite::Result<std::collections::HashMap<i64, (bool, bool)>> {
    let mut out = std::collections::HashMap::with_capacity(peer_ids.len());
    if peer_ids.is_empty() {
        return Ok(out);
    }
    let now = unix_now();
    let mut stmt =
        conn.prepare_cached("SELECT archived, muted, mute_until FROM dialogs WHERE peer_id = ?1")?;
    for &peer_id in peer_ids {
        if out.contains_key(&peer_id) {
            continue;
        }
        let mut rows = stmt.query(params![peer_id])?;
        if let Some(row) = rows.next()? {
            let archived: bool = row.get(0)?;
            let muted_flag: bool = row.get(1)?;
            let mute_until: i64 = row.get(2)?;
            let muted = if mute_until > 0 {
                mute_until > now
            } else {
                muted_flag
            };
            out.insert(peer_id, (archived, muted));
        }
    }
    Ok(out)
}

/// Bulk lookup of `(archived, muted)` dialog flags for Story peer filtering.
/// Missing peers are omitted so callers can fall back to server metadata cleanly.
pub fn dialog_story_meta(
    conn: &Connection,
    peer_ids: &[i64],
) -> rusqlite::Result<std::collections::HashMap<i64, (bool, bool)>> {
    let mut out = std::collections::HashMap::with_capacity(peer_ids.len());
    if peer_ids.is_empty() {
        return Ok(out);
    }
    let now = unix_now();
    let mut stmt = conn.prepare_cached(
        "SELECT archived, muted, mute_until FROM dialogs WHERE removed = 0 AND peer_id = ?1",
    )?;
    for &peer_id in peer_ids {
        if out.contains_key(&peer_id) {
            continue;
        }
        let mut rows = stmt.query(params![peer_id])?;
        if let Some(row) = rows.next()? {
            let archived: bool = row.get(0)?;
            let muted_flag: bool = row.get(1)?;
            let mute_until: i64 = row.get(2)?;
            let muted = if mute_until > 0 {
                mute_until > now
            } else {
                muted_flag
            };
            out.insert(peer_id, (archived, muted));
        }
    }
    Ok(out)
}

/// Writes one server row without REPLACE's double-UNIQUE delete semantics.
/// Existing peers and position owners are moved in two phases, so moving p1
/// onto p3's occupied position cannot silently delete p3.
/// `expected_live_rev`: `None` unconditionally refreshes live fields (legacy reset);
/// `Some(rev)` refreshes mutable live fields iff `dialogs.live_rev = rev` (#014).
/// Inbox/outbox read floors are monotonic and may advance across that fence.
fn save_dialog_row(
    conn: &Connection,
    position: i64,
    row: &DialogRow,
    expected_live_rev: Option<i64>,
) -> rusqlite::Result<()> {
    let old_position = dialog_position(conn, row.id)?;
    // Only a swap needs a temporary position. An unoccupied destination can
    // be assigned by the upsert itself, and an unchanged position needs no probe.
    if old_position != Some(position)
        && let Some(occupant) = dialog_at_position(conn, position)?
    {
        if old_position.is_some() {
            let temporary: i64 = conn
                .prepare_cached("SELECT COALESCE(MIN(position), 0) - 1 FROM dialogs")?
                .query_row([], |row| row.get(0))?;
            conn.prepare_cached("UPDATE dialogs SET position = ?2 WHERE peer_id = ?1")?
                .execute(params![row.id, temporary])?;
        }
        // A parked removed position is never assigned to a live peer.
        let destination = match old_position {
            Some(old) if old >= 0 && old < REMOVED_POSITION_BASE => old,
            _ => first_free_dialog_position(conn)?,
        };
        conn.prepare_cached("UPDATE dialogs SET position = ?2 WHERE peer_id = ?1")?
            .execute(params![occupant, destination])?;
    }
    let effective_mute_until = if row.mute_until > 0 {
        row.mute_until
    } else if row.muted {
        i32::MAX as i64
    } else {
        0
    };
    let effective_muted = effective_mute_until > unix_now();
    let force_refresh = expected_live_rev.is_none();
    let rev_fence = expected_live_rev.unwrap_or(-1);
    let server_pinned = row.server_pinned || row.pinned;
    let server_pin_order = if server_pinned {
        if row.server_pin_order != 0 {
            row.server_pin_order
        } else {
            (position as i32).saturating_add(1)
        }
    } else {
        0
    };
    // Resolve the durable and legacy floors by indexed probes inside the
    // write. On conflict the current cached row is already available; do not
    // issue three extra SELECTs for every dialog in a server page.
    conn.prepare_cached(
        "INSERT INTO dialogs
            (position, peer_id, kind, title, last_text, last_date, last_outgoing,
             unread, unread_mark, pinned, server_pinned, server_pin_order, archived, photo_id, read_outbox,
             read_inbox_max_id, unread_reactions, last_id, muted, mute_until, contact, bot,
             last_sender_id, last_reply_to_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?21, ?9, ?9, ?25, ?10, ?11,
                 MAX(0, ?12, COALESCE((SELECT max_id FROM outbox_watermarks WHERE peer_id = ?2), 0),
                     MIN(2147483647, COALESCE((SELECT MAX(max_id) FROM read_receipts WHERE peer_id = ?2), 0))),
                 ?22, ?13, ?14, ?15, ?23, ?16, ?17, ?19, ?20)
         ON CONFLICT(peer_id) DO UPDATE SET
             position = excluded.position,
             kind = excluded.kind,
             title = excluded.title,
             last_text = CASE WHEN (?18 = 1 OR dialogs.live_rev = ?24) THEN excluded.last_text ELSE dialogs.last_text END,
             preview_unverified = CASE WHEN (?18 = 1 OR dialogs.live_rev = ?24) THEN 0 ELSE dialogs.preview_unverified END,
             last_date = CASE WHEN (?18 = 1 OR dialogs.live_rev = ?24) THEN excluded.last_date ELSE dialogs.last_date END,
             last_outgoing = CASE WHEN (?18 = 1 OR dialogs.live_rev = ?24) THEN excluded.last_outgoing ELSE dialogs.last_outgoing END,
             unread = CASE WHEN (?18 = 1 OR dialogs.live_rev = ?24) THEN excluded.unread ELSE dialogs.unread END,
             unread_mark = CASE WHEN (?18 = 1 OR dialogs.live_rev = ?24) THEN excluded.unread_mark ELSE dialogs.unread_mark END,
             pinned = CASE WHEN (?18 = 1 OR dialogs.live_rev = ?24) THEN excluded.pinned ELSE dialogs.pinned END,
             server_pinned = CASE WHEN (?18 = 1 OR dialogs.live_rev = ?24) THEN excluded.server_pinned ELSE dialogs.server_pinned END,
             server_pin_order = CASE WHEN (?18 = 1 OR dialogs.live_rev = ?24) THEN excluded.server_pin_order ELSE dialogs.server_pin_order END,
             archived = CASE WHEN (?18 = 1 OR dialogs.live_rev = ?24) THEN excluded.archived ELSE dialogs.archived END,
             photo_id = excluded.photo_id,
             read_outbox = MAX(dialogs.read_outbox, excluded.read_outbox),
             read_inbox_max_id = MAX(dialogs.read_inbox_max_id, excluded.read_inbox_max_id),
             unread_reactions = CASE WHEN (?18 = 1 OR dialogs.live_rev = ?24) THEN excluded.unread_reactions ELSE dialogs.unread_reactions END,
             last_id = CASE WHEN (?18 = 1 OR dialogs.live_rev = ?24) THEN excluded.last_id ELSE dialogs.last_id END,
             last_sender_id = CASE WHEN (?18 = 1 OR dialogs.live_rev = ?24 OR excluded.last_id = dialogs.last_id)
                                   THEN excluded.last_sender_id ELSE dialogs.last_sender_id END,
             last_reply_to_id = CASE WHEN (?18 = 1 OR dialogs.live_rev = ?24 OR excluded.last_id = dialogs.last_id)
                                     THEN excluded.last_reply_to_id ELSE dialogs.last_reply_to_id END,
             muted = CASE WHEN (?18 = 1 OR dialogs.live_rev = ?24) THEN excluded.muted ELSE dialogs.muted END,
             mute_until = CASE WHEN (?18 = 1 OR dialogs.live_rev = ?24) THEN excluded.mute_until ELSE dialogs.mute_until END,
             contact = excluded.contact,
             bot = excluded.bot,
             removed = CASE WHEN (?18 = 1 OR dialogs.live_rev = ?24) THEN 0 ELSE dialogs.removed END,
             ghost_read = 0,
             local_pin_order = 0
         WHERE (dialogs.position, dialogs.kind, dialogs.title, dialogs.photo_id, dialogs.contact,
                dialogs.bot, dialogs.ghost_read, dialogs.local_pin_order)
            IS NOT (excluded.position, excluded.kind, excluded.title, excluded.photo_id,
                    excluded.contact, excluded.bot, 0, 0)
            OR dialogs.read_outbox < excluded.read_outbox
            OR dialogs.read_inbox_max_id < excluded.read_inbox_max_id
            OR ((?18 = 1 OR dialogs.live_rev = ?24) AND dialogs.preview_unverified != 0)
            OR ((?18 = 1 OR dialogs.live_rev = ?24 OR excluded.last_id = dialogs.last_id)
                AND (dialogs.last_sender_id, dialogs.last_reply_to_id)
                    IS NOT (excluded.last_sender_id, excluded.last_reply_to_id))
            OR ((?18 = 1 OR dialogs.live_rev = ?24) AND
                (dialogs.last_text, dialogs.last_date, dialogs.last_outgoing, dialogs.last_id,
                 dialogs.unread, dialogs.unread_mark, dialogs.unread_reactions, dialogs.pinned,
                 dialogs.server_pinned, dialogs.server_pin_order, dialogs.archived, dialogs.muted,
                 dialogs.mute_until, dialogs.removed)
                IS NOT (excluded.last_text, excluded.last_date, excluded.last_outgoing, excluded.last_id,
                        excluded.unread, excluded.unread_mark, excluded.unread_reactions, excluded.pinned,
                        excluded.server_pinned, excluded.server_pin_order, excluded.archived, excluded.muted,
                        excluded.mute_until, 0))",
    )?
    .execute(params![
        position,
        row.id,
        row.kind,
        row.title,
        row.last_text,
        row.last_date,
        row.last_outgoing,
        row.unread.max(0),
        server_pinned,
        row.archived,
        row.photo_id,
        row.read_outbox,
        row.unread_reactions,
        row.last_id,
        effective_muted,
        row.contact,
        row.bot,
        i32::from(force_refresh),
        row.last_sender_id,
        row.last_reply_to_id,
        row.unread_mark,
        row.read_inbox_max_id.max(0),
        effective_mute_until,
        rev_fence,
        server_pin_order,
    ])?;
    Ok(())
}

/// `unlimited_pins` mirrors the setting of the same name: while it is on,
/// pins are device-only, so the server's pin flags are ignored and the
/// locally collected orders are re-applied after EVERY page (the ghost_read
/// preservation pattern — the peer-keyed upsert resets rows to the default 0).
/// Stores one server page for a completed/in-flight resync generation.
/// `start == 0` performs the legacy full reset (old API, covered by its tests).
#[cfg(test)]
pub fn save_dialogs_with_pins(
    conn: &mut Connection,
    start: usize,
    rows: &[DialogRow],
    preserve_removed: bool,
    unlimited_pins: bool,
) -> rusqlite::Result<()> {
    save_dialogs_with_pins_impl(
        conn,
        start,
        rows,
        preserve_removed,
        unlimited_pins,
        false,
        None,
    )
}

/// Stores one page of a NEW generation. Unlike the legacy full reset, page 1
/// never deletes or tombstones anything: only reconcile-on-done is destructive.
/// When `snapshot_revs` is provided (captured before the page RPC), rows whose
/// `live_rev` did not advance concurrently are refreshed cleanly from the server (#014).
#[cfg(test)]
pub fn save_dialogs_generation_page(
    conn: &mut Connection,
    start: usize,
    rows: &[DialogRow],
    preserve_removed: bool,
    unlimited_pins: bool,
) -> rusqlite::Result<()> {
    // Callers that do not supply a pre-RPC snapshot fence only refresh rows
    // with `live_rev == 0` (untouched by live updates since the last reset).
    let empty_revs = std::collections::HashMap::new();
    save_dialogs_generation_page_with_revs(
        conn,
        start,
        rows,
        preserve_removed,
        unlimited_pins,
        &empty_revs,
    )
}

pub fn save_dialogs_generation_page_with_revs(
    conn: &mut Connection,
    start: usize,
    rows: &[DialogRow],
    preserve_removed: bool,
    unlimited_pins: bool,
    snapshot_revs: &std::collections::HashMap<i64, i64>,
) -> rusqlite::Result<()> {
    save_dialogs_with_pins_impl(
        conn,
        start,
        rows,
        preserve_removed,
        unlimited_pins,
        true,
        Some(snapshot_revs),
    )
}

fn save_dialogs_with_pins_impl(
    conn: &mut Connection,
    start: usize,
    rows: &[DialogRow],
    preserve_removed: bool,
    unlimited_pins: bool,
    generation: bool,
    snapshot_revs: Option<&std::collections::HashMap<i64, i64>>,
) -> rusqlite::Result<()> {
    let tx = conn.transaction()?;
    // Ghost markers and local pins live in DURABLE side tables: a multi-page
    // full resync DELETEs (default mode) or upserts the dialogs rows page by
    // page, so anything collected from the rows themselves would be lost
    // for peers a later page re-inserts. The side tables are re-applied after
    // EVERY page; the update task clears the ghost marker when a new message
    // arrives (bump_unread / note_read_inbox keep both stores in sync).
    if start == 0 && !generation {
        if preserve_removed {
            // Legacy full reset: whatever the server does not return is gone.
            // Kept rows are parked before live inserts, then finalized later.
            tx.execute("UPDATE dialogs SET removed = 1", [])?;
            park_removed_rows(&tx)?;
        } else {
            tx.execute(
                "INSERT INTO outbox_watermarks (peer_id, max_id)
                 SELECT peer_id, read_outbox FROM dialogs
                 WHERE read_outbox > 0
                 ON CONFLICT(peer_id) DO UPDATE SET max_id = excluded.max_id
                 WHERE outbox_watermarks.max_id < excluded.max_id",
                [],
            )?;
            tx.execute("DELETE FROM dialogs", [])?;
        }
    }
    for (offset, row) in rows.iter().enumerate() {
        let expected_rev = if generation {
            Some(
                snapshot_revs
                    .and_then(|map| map.get(&row.id).copied())
                    .unwrap_or(0),
            )
        } else {
            None
        };
        save_dialog_row(&tx, (start + offset) as i64, row, expected_rev)?;
    }
    tx.execute(
        "UPDATE dialogs SET unread = 0, ghost_read = 1
         WHERE peer_id IN (SELECT peer_id FROM ghost_read_peers) AND (unread != 0 OR ghost_read != 1)",
        [],
    )?;
    // #011: Keep server pins and local pins independent; derive effective `pinned`.
    project_dialog_pins(&tx, unlimited_pins)?;
    tx.commit()
}

/// Materializes `local_pin_order` from `local_pins` and derives effective `pinned`
/// from BOTH `server_pinned` and (when `unlimited_pins` is on) `local_pin_order` (#011).
/// Never overwrites `server_pinned`, `server_pin_order`, or `local_pins`.
fn project_dialog_pins(conn: &Connection, unlimited_pins: bool) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE dialogs
         SET local_pin_order = CASE WHEN removed = 0 THEN
             COALESCE((SELECT pin_order FROM local_pins WHERE local_pins.peer_id = dialogs.peer_id), 0)
         ELSE 0 END
         WHERE local_pin_order != CASE WHEN removed = 0 THEN
             COALESCE((SELECT pin_order FROM local_pins WHERE local_pins.peer_id = dialogs.peer_id), 0)
         ELSE 0 END",
        [],
    )?;
    conn.execute(
        "UPDATE dialogs
         SET pinned = CASE
             WHEN removed = 0 AND (server_pinned != 0 OR (?1 != 0 AND local_pin_order > 0))
             THEN 1 ELSE 0 END
         WHERE pinned != CASE
             WHEN removed = 0 AND (server_pinned != 0 OR (?1 != 0 AND local_pin_order > 0))
             THEN 1 ELSE 0 END",
        [i32::from(unlimited_pins)],
    )?;
    Ok(())
}

/// Finalizes ONE completed dialog generation. Until this runs, no destructive
/// assumption is made about missing peers: an interrupted resync keeps the old
/// cache instead of manufacturing removed chats or erasing them.
#[cfg(test)]
pub fn reconcile_dialog_generation(
    conn: &Connection,
    seen: &std::collections::HashSet<i64>,
    preserve_removed: bool,
    unlimited_pins: bool,
) -> rusqlite::Result<()> {
    reconcile_dialog_generation_with_revs(conn, seen, None, preserve_removed, unlimited_pins)
}

pub fn reconcile_dialog_generation_with_revs(
    conn: &Connection,
    seen: &std::collections::HashSet<i64>,
    generation_start_revs: Option<&std::collections::HashMap<i64, i64>>,
    preserve_removed: bool,
    unlimited_pins: bool,
) -> rusqlite::Result<()> {
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
    tx.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS _seen_dialogs (peer_id INTEGER PRIMARY KEY) WITHOUT ROWID;
         DELETE FROM _seen_dialogs;",
    )?;
    {
        let mut insert_seen =
            tx.prepare_cached("INSERT OR IGNORE INTO _seen_dialogs (peer_id) VALUES (?1)")?;
        for &peer_id in seen {
            insert_seen.execute([peer_id])?;
        }
        // Any dialog created or mutated live AFTER this generation started must not be
        // purged or marked removed just because the earlier server iterator didn't see it.
        if let Some(start_revs) = generation_start_revs {
            let mut cur_stmt = tx.prepare_cached(
                "SELECT peer_id, live_rev FROM dialogs WHERE removed = 0 AND live_rev > 0",
            )?;
            let mut rows = cur_stmt.query([])?;
            while let Some(row) = rows.next()? {
                let peer_id = row.get::<_, i64>(0)?;
                let rev = row.get::<_, i64>(1)?;
                let initial = start_revs.get(&peer_id).copied().unwrap_or(0);
                if rev > initial && !seen.contains(&peer_id) {
                    insert_seen.execute([peer_id])?;
                }
            }
        }
    }
    if preserve_removed {
        // Only chats missing from the COMPLETE server list become kept-removed.
        tx.execute(
            "UPDATE dialogs SET removed = 1, archived = 1, unread = 0, unread_mark = 0,
                unread_reactions = 0, ghost_read = 0, pinned = 0, server_pinned = 0,
                server_pin_order = 0, local_pin_order = 0
             WHERE removed = 0 AND peer_id NOT IN (SELECT peer_id FROM _seen_dialogs)",
            [],
        )?;
        for table in ["local_pins", "ghost_read_peers"] {
            tx.execute(
                &format!("DELETE FROM {table} WHERE peer_id IN (SELECT peer_id FROM dialogs WHERE removed = 1)"),
                [],
            )?;
        }
    } else {
        // With retention off, a completed full sync is allowed to purge both
        // the dialog and its stale ghost/pin metadata — but only at the end.
        // A server list snapshot (including one cached before v54) may be the
        // only record of a read watermark. Eviction is not an explicit forget:
        // carry its max forward, without manufacturing a timed receipt.
        tx.execute(
            "INSERT INTO outbox_watermarks (peer_id, max_id)
             SELECT peer_id, read_outbox FROM dialogs
             WHERE read_outbox > 0 AND peer_id NOT IN (SELECT peer_id FROM _seen_dialogs)
             ON CONFLICT(peer_id) DO UPDATE SET max_id = excluded.max_id
             WHERE outbox_watermarks.max_id < excluded.max_id",
            [],
        )?;
        tx.execute(
            "DELETE FROM dialogs WHERE peer_id NOT IN (SELECT peer_id FROM _seen_dialogs)",
            [],
        )?;
        for table in ["local_pins", "ghost_read_peers"] {
            tx.execute(
                &format!(
                    "DELETE FROM {table} WHERE peer_id NOT IN (SELECT peer_id FROM _seen_dialogs)"
                ),
                [],
            )?;
        }
        tx.execute(
            "DELETE FROM local_message_pins
             WHERE peer_id NOT IN (SELECT peer_id FROM _seen_dialogs)
               AND peer_id NOT IN (SELECT peer_id FROM local_channels)",
            [],
        )?;
    }
    tx.execute("DELETE FROM _seen_dialogs", [])?;

    // Rebuild positions from the actual final sets, not from cursor.loaded:
    // duplicate/moved rows and removed rows cannot collide or leave gaps.
    // Stream canonical live rows. Removed rows sort after all live positions,
    // so defer their targets until we know the final live count.
    let mut live = 0_i64;
    let mut removed = Vec::new();
    let mut targets = Vec::new();
    {
        let mut stmt = tx.prepare_cached(
            "SELECT peer_id, removed, position FROM dialogs ORDER BY position, peer_id",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let peer_id = row.get::<_, i64>(0)?;
            let current = row.get::<_, i64>(2)?;
            if row.get::<_, bool>(1)? {
                removed.push((peer_id, current));
            } else {
                if current != live {
                    targets.push((peer_id, live));
                }
                live += 1;
            }
        }
    }
    for (index, (peer_id, current)) in removed.into_iter().enumerate() {
        let position = live + index as i64;
        if current != position {
            targets.push((peer_id, position));
        }
    }
    move_dialogs(&tx, &targets)?;
    project_dialog_pins(&tx, unlimited_pins)?;
    tx.commit()
}

/// Move only displaced rows. Stage them above the occupied range first, so a
/// swap cannot collide with a still-occupied primary key in either ordering.
fn move_dialogs(conn: &Connection, targets: &[(i64, i64)]) -> rusqlite::Result<()> {
    if targets.is_empty() {
        return Ok(());
    }
    let max: i64 = conn
        .prepare_cached("SELECT COALESCE(MAX(position), 0) FROM dialogs")?
        .query_row([], |row| row.get(0))?;
    let mut set_position =
        conn.prepare_cached("UPDATE dialogs SET position = ?2 WHERE peer_id = ?1")?;
    for (index, (peer_id, _)) in targets.iter().enumerate() {
        let stage = max.max(2_000_000_000).saturating_add(1 + index as i64);
        set_position.execute(params![peer_id, stage])?;
    }
    for (peer_id, position) in targets {
        set_position.execute(params![peer_id, position])?;
    }
    Ok(())
}

const FORGET_CHAT_TABLES: &[&str] = &[
    "messages",
    "message_tombstones",
    "dialogs",
    "edited_message",
    "read_receipts",
    "outbox_watermarks",
    "last_seen",
    "ghost_exceptions",
    "ghost_typing_exceptions",
    "ghost_read_peers",
    "local_pins",
    "local_message_pins",
    "local_channels",
    "local_channel_unread",
    "peer_export_policy",
    "translations_cache",
    "outgoing_queue",
    "peer_purge_holds",
];

fn archive_chat_ops(conn: &Connection, peer_id: i64) -> rusqlite::Result<()> {
    conn.prepare_cached(
        "UPDATE dialogs SET removed = 1, archived = 1, unread = 0, unread_mark = 0,
            unread_reactions = 0, ghost_read = 0, pinned = 0, server_pinned = 0,
            server_pin_order = 0, local_pin_order = 0, live_rev = live_rev + 1
         WHERE peer_id = ?1",
    )?
    .execute([peer_id])?;
    conn.prepare_cached("DELETE FROM local_pins WHERE peer_id = ?1")?
        .execute([peer_id])?;
    conn.prepare_cached("DELETE FROM ghost_read_peers WHERE peer_id = ?1")?
        .execute([peer_id])?;
    Ok(())
}

/// Drops every local row belonging to a chat (after it was cleared or
/// deleted). Preserved-media files on disk are governed separately, but no
/// database capability may survive and reappear if the peer returns later.
#[allow(dead_code)]
pub fn forget_chat(conn: &mut Connection, peer_id: i64) -> rusqlite::Result<()> {
    let tx = conn.transaction()?;
    for table in FORGET_CHAT_TABLES {
        tx.execute(
            &format!("DELETE FROM {table} WHERE peer_id = ?1"),
            [peer_id],
        )?;
    }
    tx.commit()
}

/// Atomically clears or archives a chat AND purges its queued outgoing jobs in
/// a single SQLite transaction, returning `(topic_id, staged_file_ids)` for each
/// purged row so the caller can clean up staged files after commit.
pub fn clear_or_archive_chat_with_outbox(
    conn: &mut Connection,
    peer_id: i64,
    keep_cached: bool,
) -> rusqlite::Result<Vec<(Option<i32>, Vec<i64>)>> {
    let tx = conn.transaction()?;
    let mut purged = {
        let mut stmt = tx.prepare_cached(
            "SELECT topic_id, random_ids, payload FROM outgoing_queue WHERE peer_id = ?1 ORDER BY id",
        )?;
        let rows = stmt.query_map([peer_id], |row| {
            let topic_id: Option<i32> = row.get(0)?;
            let ids_json: String = row.get(1)?;
            let ids: Vec<i64> = serde_json::from_str(&ids_json).map_err(|err| {
                rusqlite::Error::FromSqlConversionFailure(
                    1,
                    rusqlite::types::Type::Text,
                    Box::new(err),
                )
            })?;
            let payload_json: String = row.get(2)?;
            let payload: serde_json::Value = serde_json::from_str(&payload_json).map_err(|err| {
                rusqlite::Error::FromSqlConversionFailure(
                    2,
                    rusqlite::types::Type::Text,
                    Box::new(err),
                )
            })?;
            let kind = payload.get("kind").and_then(serde_json::Value::as_str).ok_or_else(|| {
                rusqlite::Error::FromSqlConversionFailure(
                    2,
                    rusqlite::types::Type::Text,
                    "invalid outgoing payload kind".into(),
                )
            })?;
            let staged_file_ids = match kind {
                "files" | "voice" => ids,
                "text" | "rich" => Vec::new(),
                _ => {
                    return Err(rusqlite::Error::FromSqlConversionFailure(
                        2,
                        rusqlite::types::Type::Text,
                        "invalid outgoing payload kind".into(),
                    ));
                }
            };
            Ok((topic_id, staged_file_ids))
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    if keep_cached {
        tx.execute("DELETE FROM outgoing_queue WHERE peer_id = ?1", [peer_id])?;
        tx.execute("DELETE FROM peer_purge_holds WHERE peer_id = ?1", [peer_id])?;
        archive_chat_ops(&tx, peer_id)?;
    } else {
        for table in FORGET_CHAT_TABLES {
            tx.execute(
                &format!("DELETE FROM {table} WHERE peer_id = ?1"),
                [peer_id],
            )?;
        }
    }
    // A corrupt but valid row can reuse another job's staged-file ID. Only
    // unlink IDs that are no longer referenced by any surviving queue row.
    // If one row cannot be decoded, preserve every candidate file; the orphan
    // sweep will also fail closed on that database state.
    let mut referenced_ids = std::collections::HashSet::new();
    let mut references_are_valid = true;
    {
        let mut stmt = tx.prepare_cached("SELECT random_ids FROM outgoing_queue")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let ids_json: String = row.get(0)?;
            match serde_json::from_str::<Vec<i64>>(&ids_json) {
                Ok(ids) => referenced_ids.extend(ids),
                Err(_) => {
                    references_are_valid = false;
                    break;
                }
            }
        }
    }
    for (_, ids) in &mut purged {
        if references_are_valid {
            ids.retain(|id| !referenced_ids.contains(id));
        } else {
            ids.clear();
        }
    }
    tx.commit()?;
    Ok(purged)
}

/// Keeps a chat in the list but out of the way (chat caching): the history
/// stays readable, the row moves to the archive and stops counting as
/// unread. `removed = 1` marks the row as locally kept, so a full dialog
/// resync (`save_dialogs` with `preserve_removed`) spares it.
pub fn archive_chat(conn: &Connection, peer_id: i64) -> rusqlite::Result<()> {
    atomic_write(conn, |conn| archive_chat_ops(conn, peer_id))
}

/// Flags a chat as removed but cached — same UPDATE as `archive_chat`, named
/// for the update-task path where Telegram itself reports the chat gone
/// (e.g. the user was kicked and the chat became `ChatParticipants::Forbidden`).
pub fn mark_dialog_removed(conn: &Connection, peer_id: i64) -> rusqlite::Result<()> {
    archive_chat(conn, peer_id)
}

/// Device-only pin (unlimitedPins mode): no server RPC, no five-pin limit.
/// Idempotent on repeat pin; unpinning clears ONLY the local pin while preserving
/// `server_pinned` if the chat is also pinned on Telegram (#011).
pub fn set_local_pin(conn: &Connection, peer_id: i64, pinned: bool) -> rusqlite::Result<()> {
    atomic_write(conn, |conn| {
        if pinned {
            let existing_order: Option<i32> = conn
                .prepare_cached("SELECT pin_order FROM local_pins WHERE peer_id = ?1")?
                .query_row([peer_id], |row| row.get(0))
                .optional()?;
            let order: i32 = match existing_order {
                Some(ord) => ord,
                None => conn
                    .prepare_cached("SELECT COALESCE(MAX(pin_order), 0) + 1 FROM local_pins")?
                    .query_row([], |row| row.get(0))?,
            };
            let changed = conn
                .prepare_cached(
                    "UPDATE dialogs SET pinned = 1, local_pin_order = ?2, live_rev = live_rev + 1
                 WHERE peer_id = ?1 AND removed = 0",
                )?
                .execute(params![peer_id, order])?;
            if changed == 0 {
                // A durable pin without a dialog row would re-pin a peer that
                // happens to appear later, which was never the user's action.
                return Ok(());
            }
            conn.prepare_cached(
                "INSERT OR REPLACE INTO local_pins (peer_id, pin_order) VALUES (?1, ?2)",
            )?
            .execute(params![peer_id, order])?;
        } else {
            conn.prepare_cached("DELETE FROM local_pins WHERE peer_id = ?1")?
                .execute([peer_id])?;
            conn.prepare_cached(
                "UPDATE dialogs
                 SET local_pin_order = 0,
                     pinned = CASE WHEN removed = 0 AND server_pinned != 0 THEN 1 ELSE 0 END,
                     live_rev = live_rev + 1
                 WHERE peer_id = ?1",
            )?
            .execute([peer_id])?;
        }
        Ok(())
    })
}

/// Returns whether `peer_id` is currently pinned on Telegram's server (#011).
pub fn dialog_server_pinned(conn: &Connection, peer_id: i64) -> rusqlite::Result<bool> {
    Ok(conn
        .prepare_cached("SELECT server_pinned FROM dialogs WHERE peer_id = ?1 AND removed = 0")?
        .query_row([peer_id], |row| row.get::<_, bool>(0))
        .optional()?
        .unwrap_or(false))
}

/// Persists server-mode dialog pin changes into the SQLite cache immediately so
/// restarts and account switches keep pinned state before the next resync.
fn recompact_unarchived_positions(conn: &Connection) -> rusqlite::Result<()> {
    let mut targets = Vec::new();
    let mut target_len = 0_i64;
    {
        let mut stmt = conn.prepare_cached(
            "SELECT peer_id, position
             FROM dialogs
             WHERE removed = 0 AND archived = 0
             ORDER BY pinned DESC,
                      CASE WHEN pinned = 1 THEN position ELSE -last_date END ASC,
                      position ASC,
                      peer_id ASC",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            if row.get::<_, i64>(1)? != target_len {
                targets.push((row.get(0)?, target_len));
            }
            target_len += 1;
        }
    }
    if targets.is_empty() {
        return Ok(());
    }
    let conflicting: Vec<i64> = {
        let mut stmt = conn.prepare_cached(
            "SELECT peer_id
             FROM dialogs
             WHERE (removed != 0 OR archived != 0)
               AND position >= 0
               AND position < ?1
             ORDER BY position ASC, peer_id ASC",
        )?;
        stmt.query_map([target_len], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?
    };
    if !conflicting.is_empty() {
        let mut set_pos =
            conn.prepare_cached("UPDATE dialogs SET position = ?2 WHERE peer_id = ?1")?;
        let max_pos: i64 = conn.query_row(
            "SELECT COALESCE(MAX(position), 0) FROM dialogs",
            [],
            |row| row.get(0),
        )?;
        let mut next_free = max_pos.max(target_len).saturating_add(1);
        for peer_id in conflicting {
            set_pos.execute(params![peer_id, next_free])?;
            next_free = next_free.saturating_add(1);
        }
    }
    move_dialogs(conn, &targets)
}

#[cfg(test)]
pub fn set_server_pin(conn: &Connection, peer_id: i64, pinned: bool) -> rusqlite::Result<()> {
    set_server_pin_with_mode(conn, peer_id, pinned, false)
}

/// Persists server-mode dialog pin changes into `server_pinned` / `server_pin_order`
/// regardless of `unlimited_pins`, bumps `live_rev`, and projects effective `pinned` (#011).
pub fn set_server_pin_with_mode(
    conn: &Connection,
    peer_id: i64,
    pinned: bool,
    unlimited_pins: bool,
) -> rusqlite::Result<()> {
    atomic_write(conn, |conn| {
        if pinned {
            let min_pos: i64 = conn.query_row(
                "SELECT COALESCE(MIN(position), 0) - 1 FROM dialogs",
                [],
                |row| row.get(0),
            )?;
            let min_rank: i32 = conn.query_row(
                "SELECT COALESCE(MIN(server_pin_order), 1) - 1 FROM dialogs WHERE server_pinned != 0",
                [],
                |row| row.get(0),
            )?;
            conn.prepare_cached(
                "UPDATE dialogs
                 SET server_pinned = 1,
                     server_pin_order = ?3,
                     pinned = 1,
                     position = ?2,
                     live_rev = live_rev + 1
                 WHERE peer_id = ?1 AND removed = 0",
            )?
            .execute(params![peer_id, min_pos, min_rank])?;
        } else {
            conn.prepare_cached(
                "UPDATE dialogs
                 SET server_pinned = 0,
                     server_pin_order = 0,
                     pinned = CASE WHEN removed = 0 AND ?2 != 0 AND local_pin_order > 0 THEN 1 ELSE 0 END,
                     live_rev = live_rev + 1
                 WHERE peer_id = ?1",
            )?
            .execute(params![peer_id, i32::from(unlimited_pins)])?;
            recompact_unarchived_positions(conn)?;
        }
        Ok(())
    })
}

/// Reconciles server-mode pinned dialogs order from Telegram's `UpdatePinnedDialogs`.
#[cfg(test)]
pub fn sync_server_pinned_order(conn: &Connection, ordered_ids: &[i64]) -> rusqlite::Result<()> {
    sync_server_pinned_order_with_mode(conn, ordered_ids, false)
}

/// Updates `server_pinned` / `server_pin_order` from `UpdatePinnedDialogs` without
/// touching `local_pins`, and projects effective `pinned` for `unlimited_pins` (#011).
pub fn sync_server_pinned_order_with_mode(
    conn: &Connection,
    ordered_ids: &[i64],
    unlimited_pins: bool,
) -> rusqlite::Result<()> {
    atomic_write(conn, |conn| {
        let mut deduped: Vec<i64> = Vec::with_capacity(ordered_ids.len());
        let mut seen = std::collections::HashSet::with_capacity(ordered_ids.len());
        for &id in ordered_ids {
            if seen.insert(id) {
                deduped.push(id);
            }
        }
        conn.execute(
            "UPDATE dialogs
             SET server_pinned = 0,
                 server_pin_order = 0,
                 live_rev = live_rev + 1
             WHERE removed = 0 AND archived = 0 AND (server_pinned != 0 OR server_pin_order != 0)",
            [],
        )?;
        if !deduped.is_empty() {
            let base_pos: i64 = conn.query_row(
                "SELECT COALESCE(MIN(position), 0) - ?1 - 1 FROM dialogs",
                [deduped.len() as i64],
                |row| row.get(0),
            )?;
            let mut stmt = conn.prepare_cached(
                "UPDATE dialogs
                 SET server_pinned = 1,
                     server_pin_order = ?3,
                     position = ?2,
                     live_rev = live_rev + 1
                 WHERE peer_id = ?1 AND removed = 0 AND archived = 0",
            )?;
            for (idx, &peer_id) in deduped.iter().enumerate() {
                stmt.execute(params![peer_id, base_pos + idx as i64, (idx + 1) as i32])?;
            }
        }
        project_dialog_pins(conn, unlimited_pins)?;
        recompact_unarchived_positions(conn)?;
        Ok(())
    })
}

/// Loads cached non-removed effectively pinned dialogs (server pins first in Telegram
/// order, then local-only pins newest-first) that were not part of the first network
/// page so `unlimitedPins` resync never drops pinned chats from the top (#011).
pub fn load_missing_local_pinned_dialogs(
    conn: &Connection,
    present: &std::collections::HashSet<i64>,
) -> rusqlite::Result<Vec<DialogRow>> {
    let mut stmt = conn.prepare_cached(&format!(
        "SELECT {DIALOG_COLUMNS}
         FROM dialogs
         WHERE removed = 0 AND pinned != 0
         ORDER BY server_pinned DESC,
                  CASE WHEN server_pinned != 0 THEN server_pin_order ELSE 0 END ASC,
                  local_pin_order DESC,
                  peer_id ASC"
    ))?;
    let mut out = Vec::new();
    for row in stmt.query_map([], map_dialog_row)? {
        let d = row?;
        if !present.contains(&d.id) && d.pinned {
            out.push(d);
        }
    }
    Ok(out)
}

/// The stored pin state of one dialog, if the row exists.
#[cfg(test)]
pub fn dialog_pin_state(conn: &Connection, peer_id: i64) -> rusqlite::Result<Option<(bool, i32)>> {
    conn.prepare_cached("SELECT pinned, local_pin_order FROM dialogs WHERE peer_id = ?1")?
        .query_row([peer_id], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()
}

/// Reflects the stored pin state (`pinned`, `server_pinned`, `server_pin_order`,
/// `local_pin_order`) onto a freshly loaded server page (#011).
pub fn overlay_local_pins(conn: &Connection, rows: &mut [DialogRow]) -> rusqlite::Result<()> {
    if rows.is_empty() {
        return Ok(());
    }
    let ids: Vec<_> = rows.iter().map(|row| row.id).collect();
    let mut stmt = conn.prepare_cached(
        "SELECT peer_id, pinned, server_pinned, server_pin_order, local_pin_order
         FROM dialogs WHERE peer_id IN (SELECT value FROM json_each(?1))",
    )?;
    let states: std::collections::HashMap<i64, (bool, bool, i32, i32)> = stmt
        .query_map([to_json(&ids)], |row| {
            Ok((
                row.get(0)?,
                (row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?),
            ))
        })?
        .collect::<rusqlite::Result<_>>()?;
    for row in rows {
        if let Some(&(pinned, server_pinned, server_pin_order, local_pin_order)) =
            states.get(&row.id)
        {
            row.pinned = pinned;
            row.server_pinned = server_pinned;
            row.server_pin_order = server_pin_order;
            row.local_pin_order = local_pin_order;
        }
    }
    Ok(())
}

// Keep the 41 column positions used by map_message_row identical for every
// cached query. concat! builds each SQL string at compile time.
macro_rules! message_columns {
    () => {
        "m.id, m.peer_id, m.sender_id, m.sender_name, m.date, m.text, m.kind, m.outgoing, m.edited,
         m.image_w, m.image_h, m.file_name, m.file_size, m.playable, m.grouped_id, m.reactions,
         m.reply_to_id, m.entities, m.web, m.duration, m.ephemeral, m.deleted, m.deleted_at,
         m.media_path, m.stripped, m.fwd_name, m.fwd_date, m.poll_json, m.comments, m.replies_count,
         m.invert_media, m.forwards, m.reply_markup_json, m.rich_content_json, m.export_protected,
         m.topic_id, m.edit_date, m.service_json, m.media_spoiler, m.media_identity, m.todo_json"
    };
}

/// Lists all locally pinned messages for `peer_id` newest-pin first, resolving
/// cached message details when available (`None` if evicted from cache).
pub fn list_local_message_pins(
    conn: &Connection,
    peer_id: i64,
) -> rusqlite::Result<Vec<LocalMessagePin>> {
    let mut stmt = conn.prepare_cached(concat!(
        "SELECT lmp.peer_id, lmp.message_id, lmp.pinned_at, ",
        message_columns!(),
        " FROM local_message_pins lmp
          LEFT JOIN messages m ON m.peer_id = lmp.peer_id AND m.id = lmp.message_id
          WHERE lmp.peer_id = ?1
          ORDER BY lmp.pinned_at DESC, lmp.message_id DESC",
    ))?;
    stmt.query_map([peer_id], |row| {
        let peer_id: i64 = row.get(0)?;
        let message_id: i32 = row.get(1)?;
        let pinned_at: i64 = row.get(2)?;
        let message = if row.get::<_, Option<i32>>(3)?.is_some() {
            Some(map_message_row_at(row, 3)?)
        } else {
            None
        };
        Ok(LocalMessagePin {
            peer_id,
            message_id,
            pinned_at,
            message,
        })
    })?
    .collect()
}

/// Pins or unpins a single message locally in `peer_id`. Repeat pins preserve
/// the original `pinned_at`; repeat unpins succeed idempotently.
pub fn set_local_message_pin(
    conn: &mut Connection,
    peer_id: i64,
    message_id: i32,
    pinned: bool,
    now_sec: i64,
) -> Result<(), crate::error::UiError> {
    if !pinned {
        conn.prepare_cached(
            "DELETE FROM local_message_pins WHERE peer_id = ?1 AND message_id = ?2",
        )?
        .execute(params![peer_id, message_id])?;
        return Ok(());
    }
    if message_id <= 0 {
        return Err(crate::error::UiError::new(
            "INVALID_INPUT",
            "message_id must be positive",
        ));
    }
    let Some(msg) = get_message_checked(conn, peer_id, message_id)? else {
        return Err(crate::error::UiError::new(
            "MESSAGE_UNPINNABLE",
            "message not found in chat",
        ));
    };
    if msg.deleted || msg.ephemeral || msg.kind == "service" {
        return Err(crate::error::UiError::new(
            "MESSAGE_UNPINNABLE",
            "deleted, ephemeral, or service messages cannot be pinned locally",
        ));
    }
    conn.prepare_cached(
        "INSERT INTO local_message_pins (peer_id, message_id, pinned_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(peer_id, message_id) DO NOTHING",
    )?
    .execute(params![peer_id, message_id, now_sec])?;
    Ok(())
}

/// Removes all locally pinned messages for `peer_id`.
pub fn clear_local_message_pins(conn: &Connection, peer_id: i64) -> rusqlite::Result<()> {
    conn.prepare_cached("DELETE FROM local_message_pins WHERE peer_id = ?1")?
        .execute([peer_id])?;
    Ok(())
}

/// Checked form for callers that must distinguish an uncached peer (`false`)
/// from a storage failure (`Err`).
pub fn dialog_is_removed_checked(conn: &Connection, peer_id: i64) -> rusqlite::Result<bool> {
    conn.prepare_cached("SELECT removed FROM dialogs WHERE peer_id = ?1")?
        .query_row([peer_id], |row| row.get::<_, i64>(0))
        .optional()
        .map(|removed| removed.is_some_and(|removed| removed != 0))
}

/// Compatibility wrapper for the existing command boundary. A storage error
/// is deliberately fail-closed: treating it as "not removed" would fetch an
/// empty server page and destructively reconcile the only local history.
pub fn dialog_is_removed(conn: &Connection, peer_id: i64) -> bool {
    dialog_is_removed_checked(conn, peer_id).unwrap_or(true)
}

/// Replaces the reactions shown under one message.
pub fn set_reactions(
    conn: &Connection,
    peer_id: i64,
    id: i32,
    reactions: &[Reaction],
) -> rusqlite::Result<()> {
    conn.prepare_cached("UPDATE messages SET reactions = ?3 WHERE peer_id = ?1 AND id = ?2")?
        .execute(params![peer_id, id, encode_reactions(reactions)])?;
    Ok(())
}

/// Updates the cached forward counter of one message.
pub fn update_message_forwards(
    conn: &Connection,
    peer_id: i64,
    id: i32,
    forwards: i32,
) -> rusqlite::Result<()> {
    conn.prepare_cached("UPDATE messages SET forwards = ?3 WHERE peer_id = ?1 AND id = ?2")?
        .execute(params![peer_id, id, forwards])?;
    Ok(())
}

/// A public channel followed locally without subscribing on Telegram.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct LocalChannelRow {
    pub peer_id: i64,
    pub access_hash: i64,
    pub username: String,
    pub title: String,
    pub photo_id: Option<i64>,
    pub last_msg_id: i32,
    pub unread_count: i32,
    pub last_text: String,
    pub last_date: i64,
    pub added_at: i64,
    /// Hex identity assigned by SQLite on insert. Migrated rows have an empty ID.
    pub subscription_id: String,
    /// Snapshot boundary for bulk reads; partial pages can exceed the sync cursor.
    pub read_through_id: i32,
}

pub fn list_local_channels(conn: &Connection) -> rusqlite::Result<Vec<LocalChannelRow>> {
    let mut stmt = conn.prepare_cached(
        "SELECT lc.peer_id, lc.access_hash, lc.username, lc.title, lc.photo_id, lc.last_msg_id,
                lc.unread_count, CASE WHEN lc.preview_unverified != 0 THEN 'Сообщение' ELSE lc.last_text END, lc.last_date, lc.added_at,
                lower(hex(lc.subscription_id)),
                MAX(lc.last_msg_id, COALESCE((SELECT MAX(message_id) FROM local_channel_unread
                                              WHERE peer_id = lc.peer_id), 0))
         FROM local_channels lc
         WHERE NOT EXISTS (
             SELECT 1 FROM dialogs d WHERE d.peer_id = lc.peer_id AND d.kind = 'channel'
         )
         ORDER BY lc.last_date DESC, lc.added_at DESC",
    )?;
    stmt.query_map([], |row| {
        Ok(LocalChannelRow {
            peer_id: row.get(0)?,
            access_hash: row.get(1)?,
            username: row.get(2)?,
            title: row.get(3)?,
            photo_id: row.get(4)?,
            last_msg_id: row.get(5)?,
            unread_count: row.get(6)?,
            last_text: row.get(7)?,
            last_date: row.get(8)?,
            added_at: row.get(9)?,
            subscription_id: row.get(10)?,
            read_through_id: row.get(11)?,
        })
    })?
    .collect()
}

pub fn upsert_local_channel(conn: &Connection, row: &LocalChannelRow) -> rusqlite::Result<()> {
    let initial_synced: i64 = if row.last_msg_id > 0 { 1 } else { 0 };
    conn.prepare_cached(
        "INSERT INTO local_channels (
            peer_id, access_hash, username, title, photo_id,
            last_msg_id, unread_count, last_text, last_date, added_at, initial_synced,
            subscription_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, randomblob(16))
         ON CONFLICT(peer_id) DO UPDATE SET
            access_hash = excluded.access_hash,
            username = excluded.username,
            title = excluded.title,
            photo_id = excluded.photo_id,
            last_msg_id = MAX(local_channels.last_msg_id, excluded.last_msg_id),
            last_text = CASE WHEN excluded.last_msg_id >= local_channels.last_msg_id AND excluded.last_text != '' THEN excluded.last_text ELSE local_channels.last_text END,
            preview_unverified = CASE WHEN excluded.last_msg_id >= local_channels.last_msg_id AND excluded.last_text != '' THEN 0 ELSE local_channels.preview_unverified END,
            last_date = MAX(local_channels.last_date, excluded.last_date),
            initial_synced = MAX(local_channels.initial_synced, excluded.initial_synced)",
    )?
    .execute(params![
        row.peer_id,
        row.access_hash,
        row.username,
        row.title,
        row.photo_id,
        row.last_msg_id,
        row.unread_count,
        row.last_text,
        row.last_date,
        row.added_at,
        initial_synced,
    ])?;
    Ok(())
}

fn clear_local_channel_unread(conn: &Connection, peer_id: i64) -> rusqlite::Result<()> {
    conn.prepare_cached("DELETE FROM local_channel_unread WHERE peer_id = ?1")?
        .execute([peer_id])?;
    Ok(())
}

pub(crate) fn local_channel_subscription_id(
    conn: &Connection,
    peer_id: i64,
) -> rusqlite::Result<Option<String>> {
    conn.prepare_cached("SELECT lower(hex(subscription_id)) FROM local_channels WHERE peer_id = ?1")?
        .query_row([peer_id], |row| row.get(0))
        .optional()
}

/// A delayed UI removal or remote join must leave a replacement subscription intact.
pub(crate) fn remove_local_channel_subscription(
    conn: &Connection,
    peer_id: i64,
    subscription_id: &str,
) -> rusqlite::Result<bool> {
    atomic_write(conn, |conn| {
        let removed = conn
            .prepare_cached(
                "DELETE FROM local_channels WHERE peer_id = ?1 AND lower(hex(subscription_id)) = ?2",
            )?
            .execute(params![peer_id, subscription_id])?
            > 0;
        if removed {
            clear_local_channel_unread(conn, peer_id)?;
        }
        Ok(removed)
    })
}

/// Keep posts newer than the displayed boundary, even during partial refreshes.
pub(crate) fn mark_local_channel_read(
    conn: &Connection,
    peer_id: i64,
    subscription_id: &str,
    max_id: i32,
) -> rusqlite::Result<bool> {
    if max_id <= 0 {
        return Ok(false);
    }
    atomic_write(conn, |conn| {
        // Pre-v45 counts have no IDs and predate the displayed head. Only
        // tracked IDs above it can survive a read, including evicted posts.
        let marked = conn
            .prepare_cached(
                "UPDATE local_channels SET unread_count = (
                     SELECT COUNT(*) FROM local_channel_unread
                     WHERE peer_id = ?1 AND message_id > ?3
                 )
                 WHERE peer_id = ?1 AND lower(hex(subscription_id)) = ?2",
            )?
            .execute(params![peer_id, subscription_id, max_id])?
            > 0;
        if marked {
            conn.prepare_cached(
                "DELETE FROM local_channel_unread WHERE peer_id = ?1 AND message_id <= ?2",
            )?
            .execute(params![peer_id, max_id])?;
        }
        Ok(marked)
    })
}

pub fn get_local_channel_catchup(conn: &Connection, peer_id: i64) -> rusqlite::Result<(i32, i32)> {
    conn.prepare_cached(
        "SELECT catchup_head_id, catchup_floor_id FROM local_channels WHERE peer_id = ?1",
    )?
    .query_row([peer_id], |row| Ok((row.get(0)?, row.get(1)?)))
    .optional()
    .map(|opt| opt.unwrap_or((0, 0)))
}

pub fn set_local_channel_catchup(
    conn: &Connection,
    peer_id: i64,
    head_id: i32,
    floor_id: i32,
) -> rusqlite::Result<()> {
    conn.prepare_cached(
        "UPDATE local_channels SET catchup_head_id = ?2, catchup_floor_id = ?3 WHERE peer_id = ?1",
    )?
    .execute(params![peer_id, head_id, floor_id])?;
    Ok(())
}

/// Count before inserting the page, then derive the preview from the committed
/// message versions. A rejected raw head still advances the pagination cursor.
pub fn save_local_channel_page_in_tx(
    conn: &Connection,
    peer_id: i64,
    access_hash: Option<i64>,
    meta: Option<(&str, Option<i64>)>,
    rows: &[MessageRow],
    advance_watermark: bool,
) -> rusqlite::Result<i32> {
    let ids: Vec<i32> = rows.iter().map(|row| row.id).collect();
    let delta = update_local_channel_sync_in_tx(
        conn,
        peer_id,
        access_hash,
        meta,
        &ids,
        "",
        0,
        advance_watermark,
    )?;
    save_messages_inner(conn, rows)?;
    if !rows.is_empty() {
        refresh_local_channel_preview(conn, peer_id)?;
    }
    Ok(delta)
}

pub fn update_local_channel_sync_in_tx(
    conn: &Connection,
    peer_id: i64,
    access_hash: Option<i64>,
    meta: Option<(&str, Option<i64>)>,
    fetched_msg_ids: &[i32],
    last_text: &str,
    last_date: i64,
    advance_watermark: bool,
) -> rusqlite::Result<i32> {
    let current_state: Option<(i32, i64)> = match conn
        .prepare_cached(
            "SELECT last_msg_id, initial_synced FROM local_channels WHERE peer_id = ?1",
        )?
        .query_row([peer_id], |row| Ok((row.get(0)?, row.get(1)?)))
    {
        Ok(state) => Some(state),
        Err(rusqlite::Error::QueryReturnedNoRows) => None,
        Err(err) => return Err(err),
    };
    let Some((current_last_msg_id, initial_synced)) = current_state else {
        return Ok(0);
    };
    let unread_delta = if initial_synced != 0 || current_last_msg_id > 0 {
        let mut unseen: Vec<i32> = fetched_msg_ids
            .iter()
            .copied()
            .filter(|&id| id > current_last_msg_id)
            .collect();
        unseen.sort_unstable();
        unseen.dedup();
        if unseen.is_empty() {
            0
        } else {
            // One cached statement for all catch-up pages. A late response may
            // include hard-deleted posts that save_messages_inner will reject.
            // A previously counted post can be missing from the message cache
            // during a long catch-up. Only a new unread ID increments the badge.
            let added = conn
                .prepare_cached(
                    "INSERT OR IGNORE INTO local_channel_unread(peer_id, message_id)
                 SELECT ?1, fetched.value FROM json_each(?2) AS fetched
                 WHERE NOT EXISTS (SELECT 1 FROM messages WHERE peer_id = ?1 AND id = fetched.value)
                   AND NOT EXISTS (SELECT 1 FROM message_tombstones
                                   WHERE peer_id = ?1 AND message_id = fetched.value)",
                )?
                .execute(params![peer_id, to_json(&unseen)])?;
            i32::try_from(added)
                .map_err(|_| rusqlite::Error::IntegralValueOutOfRange(0, added as i64))?
        }
    } else {
        0
    };
    let new_max_id = fetched_msg_ids.iter().copied().max();
    if advance_watermark {
        if let Some(hash) = access_hash {
            conn.prepare_cached(
                "UPDATE local_channels
                 SET access_hash = ?2,
                     last_msg_id = MAX(last_msg_id, COALESCE(?3, last_msg_id)),
                     unread_count = unread_count + ?4,
                     last_text = CASE WHEN ?3 >= last_msg_id AND ?5 != '' THEN ?5 ELSE last_text END,
                     preview_unverified = CASE WHEN ?3 >= last_msg_id AND ?5 != '' THEN 0 ELSE preview_unverified END,
                     last_date = CASE WHEN ?3 >= last_msg_id THEN MAX(last_date, ?6) ELSE last_date END,
                     initial_synced = 1
                 WHERE peer_id = ?1",
            )?
            .execute(params![
                peer_id,
                hash,
                new_max_id,
                unread_delta,
                last_text,
                last_date
            ])?;
        } else {
            conn.prepare_cached(
                "UPDATE local_channels
                 SET last_msg_id = MAX(last_msg_id, COALESCE(?2, last_msg_id)),
                     unread_count = unread_count + ?3,
                     last_text = CASE WHEN ?2 >= last_msg_id AND ?4 != '' THEN ?4 ELSE last_text END,
                     preview_unverified = CASE WHEN ?2 >= last_msg_id AND ?4 != '' THEN 0 ELSE preview_unverified END,
                     last_date = CASE WHEN ?2 >= last_msg_id THEN MAX(last_date, ?5) ELSE last_date END,
                     initial_synced = 1
                 WHERE peer_id = ?1",
            )?
            .execute(params![
                peer_id,
                new_max_id,
                unread_delta,
                last_text,
                last_date
            ])?;
        }
    } else {
        conn.prepare_cached(
            "UPDATE local_channels
             SET unread_count = unread_count + ?3,
                 last_text = CASE WHEN ?2 >= last_msg_id AND ?5 > last_date AND ?4 != '' THEN ?4 ELSE last_text END,
                     preview_unverified = CASE WHEN ?2 >= last_msg_id AND ?5 > last_date AND ?4 != '' THEN 0 ELSE preview_unverified END,
                 last_date = CASE WHEN ?2 >= last_msg_id AND ?5 > last_date THEN ?5 ELSE last_date END
             WHERE peer_id = ?1",
        )?
        .execute(params![
            peer_id,
            new_max_id,
            unread_delta,
            last_text,
            last_date
        ])?;
    }
    if let Some((title, photo_id)) = meta {
        if !title.is_empty() {
            conn.prepare_cached(
                "UPDATE local_channels
                 SET title = ?2, photo_id = ?3
                 WHERE peer_id = ?1 AND (title IS NOT ?2 OR photo_id IS NOT ?3)",
            )?
            .execute(params![peer_id, title, photo_id])?;
        } else {
            conn.prepare_cached(
                "UPDATE local_channels
                 SET photo_id = ?2
                 WHERE peer_id = ?1 AND photo_id IS NOT ?2",
            )?
            .execute(params![peer_id, photo_id])?;
        }
    }
    Ok(unread_delta)
}

fn live_ids_before(
    conn: &Connection,
    peer_id: i64,
    before_id: Option<i32>,
) -> rusqlite::Result<Vec<i32>> {
    let upper = before_id.map_or(i64::from(i32::MAX) + 1, i64::from);
    let mut stmt = conn.prepare_cached(
        "SELECT id FROM messages WHERE peer_id = ?1 AND id < ?2 AND deleted = 0 ORDER BY id",
    )?;
    stmt.query_map(params![peer_id, upper], |r| r.get(0))?
        .collect()
}

#[cfg(test)]
pub fn local_channel_is_current(
    conn: &Connection,
    channel: &LocalChannelRow,
) -> rusqlite::Result<bool> {
    local_channel_is_current_with_subscription(conn, channel, None)
}

pub(crate) fn local_channel_refresh_is_current(
    conn: &Connection,
    channel: &LocalChannelRow,
) -> rusqlite::Result<bool> {
    local_channel_is_current_with_subscription(conn, channel, Some(&channel.subscription_id))
}

fn local_channel_is_current_with_subscription(
    conn: &Connection,
    channel: &LocalChannelRow,
    subscription_id: Option<&str>,
) -> rusqlite::Result<bool> {
    conn.prepare_cached(
        "SELECT EXISTS (SELECT 1 FROM local_channels
         WHERE peer_id = ?1 AND added_at = ?2 AND username = ?3
           AND last_msg_id = ?4 AND (?5 IS NULL OR lower(hex(subscription_id)) = ?5)
           AND NOT EXISTS (
                SELECT 1 FROM dialogs WHERE peer_id = ?1 AND kind = 'channel'
            ))",
    )?
    .query_row(
        params![
            channel.peer_id,
            channel.added_at,
            channel.username,
            channel.last_msg_id,
            subscription_id,
        ],
        |row| row.get(0),
    )
}

// A tracked post can be evicted before OR during the request. Snapshot its
// ID independently of cache residency and recheck both at commit time.
fn tracked_ids_before(
    conn: &Connection,
    peer_id: i64,
    before_id: Option<i32>,
) -> rusqlite::Result<Vec<i32>> {
    let upper = before_id.map_or(i64::from(i32::MAX) + 1, i64::from);
    let mut stmt = conn.prepare_cached(
        "SELECT message_id FROM local_message_pins WHERE peer_id = ?1 AND message_id < ?2
         UNION
         SELECT message_id FROM local_channel_unread WHERE peer_id = ?1 AND message_id < ?2
         ORDER BY message_id",
    )?;
    stmt.query_map(params![peer_id, upper], |row| row.get(0))?
        .collect()
}

/// Capture the exact pre-request set. A quote jump or history load can fill
/// a gap below the original head before this channel refresh completes.
#[cfg(test)]
pub(crate) fn local_channel_snapshot(
    conn: &Connection,
    channel: &LocalChannelRow,
) -> rusqlite::Result<Option<HistorySnapshot>> {
    if !local_channel_is_current(conn, channel)? {
        return Ok(None);
    }
    history_snapshot(conn, channel.peer_id, None).map(Some)
}

pub(crate) fn local_channel_refresh_snapshot(
    conn: &Connection,
    channel: &LocalChannelRow,
) -> rusqlite::Result<Option<HistorySnapshot>> {
    if !local_channel_refresh_is_current(conn, channel)? {
        return Ok(None);
    }
    history_snapshot(conn, channel.peer_id, None).map(Some)
}

/// Retire only IDs which remain tracked and absent at commit time. A late
/// refill, a new pin in a gap, or a previous delete must not be swept up by
/// an old response. Write the same durable choice as an uncached live delete.
fn retire_evicted_ids(
    conn: &Connection,
    peer_id: i64,
    snapshot: &HistorySnapshot,
    lower: i32,
    save: bool,
    now: i64,
    returned: impl Fn(i32) -> bool,
) -> rusqlite::Result<Vec<i32>> {
    let start = snapshot.tracked_ids.partition_point(|&id| id < lower);
    let candidates: Vec<_> = snapshot.tracked_ids[start..]
        .iter()
        .copied()
        .filter(|&id| !returned(id))
        .collect();
    if candidates.is_empty() {
        return Ok(Vec::new());
    }
    let mut tracked = conn.prepare_cached(
        "SELECT value FROM json_each(?2) AS ids
         WHERE NOT EXISTS (SELECT 1 FROM messages WHERE peer_id = ?1 AND id = ids.value)
           AND (EXISTS (SELECT 1 FROM local_message_pins WHERE peer_id = ?1 AND message_id = ids.value)
             OR EXISTS (SELECT 1 FROM local_channel_unread WHERE peer_id = ?1 AND message_id = ids.value))",
    )?;
    let missing = tracked
        .query_map(params![peer_id, to_json(&candidates)], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<i32>>>()?;
    if !missing.is_empty() {
        conn.prepare_cached(
            "INSERT OR IGNORE INTO message_tombstones (peer_id, message_id, deleted_at, keep_locally)
             SELECT ?1, value, ?3, ?4 FROM json_each(?2) AS ids
             WHERE NOT EXISTS (SELECT 1 FROM message_tombstones
                               WHERE peer_id = 0 AND ?1 > ?5 AND message_id = ids.value)",
        )?.execute(params![peer_id, to_json(&missing), now, save, CHANNEL_ID_CEILING])?;
        clear_deleted_side_rows(conn, Some(peer_id), &missing, save)?;
    }
    Ok(missing)
}

// Only recheck rows absent from the response. A concurrent delete or trim
// may have retired a candidate, and a live gap fill was never in the snapshot.
fn missing_live_ids(
    conn: &Connection,
    peer_id: i64,
    snapshot: &HistorySnapshot,
    lower: i32,
    present: impl Fn(i32) -> bool,
) -> rusqlite::Result<Vec<i32>> {
    let start = snapshot.live_ids.partition_point(|&id| id < lower);
    let candidates: Vec<_> = snapshot.live_ids[start..]
        .iter()
        .copied()
        .filter(|&id| !present(id))
        .collect();
    if candidates.is_empty() {
        return Ok(candidates);
    }
    let mut stmt = conn.prepare_cached(
        "SELECT id FROM messages WHERE peer_id = ?1 AND deleted = 0
         AND id IN (SELECT value FROM json_each(?2)) ORDER BY id",
    )?;
    stmt.query_map(params![peer_id, to_json(&candidates)], |row| row.get(0))?
        .collect()
}

/// Reconciles cached live posts inside a confirmed contiguous snapshot range
/// starting at min_confirmed_id. Limit deletion to live or tracked IDs
/// known before the request, and preserve earlier retention decisions.
pub(crate) fn reconcile_local_channel_deleted_in_tx(
    conn: &Connection,
    peer_id: i64,
    min_confirmed_id: i32,
    snapshot: &HistorySnapshot,
    present_ids: &std::collections::HashSet<i32>,
    save_deleted: bool,
    now_unix: i64,
) -> rusqlite::Result<usize> {
    let mut evicted = retire_evicted_ids(
        conn,
        peer_id,
        snapshot,
        min_confirmed_id,
        save_deleted,
        now_unix,
        |id| present_ids.contains(&id),
    )?;
    let missing = missing_live_ids(conn, peer_id, snapshot, min_confirmed_id, |id| {
        present_ids.contains(&id)
    })?;
    if missing.is_empty() && evicted.is_empty() {
        return Ok(0);
    }
    if !missing.is_empty() {
        let missing_json = to_json(&missing);
        if save_deleted {
            conn.prepare_cached(
                "UPDATE messages
                 SET deleted = 1, deleted_at = COALESCE(deleted_at, ?3)
                 WHERE peer_id = ?1 AND deleted = 0 AND id IN (SELECT value FROM json_each(?2))",
            )?
            .execute(params![peer_id, missing_json, now_unix])?;
        } else {
            // Consistent with `delete_messages_inner`: never hard-delete rows that carry cached
            // media_path references (mark deleted = 1 instead so saved/anti-delete media stays intact).
            conn.prepare_cached(
                "DELETE FROM translations_cache
                 WHERE peer_id = ?1 AND message_id IN (SELECT value FROM json_each(?2))",
            )?
            .execute(params![peer_id, missing_json])?;
            conn.prepare_cached(
                "INSERT OR IGNORE INTO message_tombstones (peer_id, message_id, deleted_at)
                 SELECT ?1, id, ?3 FROM messages
                 WHERE peer_id = ?1 AND deleted = 0 AND media_path IS NULL
                   AND id IN (SELECT value FROM json_each(?2))",
            )?
            .execute(params![peer_id, missing_json, now_unix])?;
            conn.prepare_cached(
                "DELETE FROM messages
                 WHERE peer_id = ?1 AND deleted = 0 AND media_path IS NULL
                   AND id IN (SELECT value FROM json_each(?2))",
            )?
            .execute(params![peer_id, missing_json])?;
            conn.prepare_cached(
                "UPDATE messages
                 SET deleted = 1, deleted_at = COALESCE(deleted_at, ?3)
                 WHERE peer_id = ?1 AND deleted = 0 AND media_path IS NOT NULL
                   AND id IN (SELECT value FROM json_each(?2))",
            )?
            .execute(params![peer_id, missing_json, now_unix])?;
        }
        conn.prepare_cached(
            "DELETE FROM local_message_pins
             WHERE peer_id = ?1 AND message_id IN (SELECT value FROM json_each(?2))",
        )?
        .execute(params![peer_id, missing_json])?;
        if !save_deleted {
            clear_hard_deleted_revisions(conn, Some(peer_id), &missing_json)?;
        }
    }
    evicted.extend(missing);
    refresh_local_channel_after_deletions(conn, peer_id, &evicted)?;
    Ok(evicted.len())
}

fn refresh_local_channel_after_deletions(
    conn: &Connection,
    peer_id: i64,
    ids: &[i32],
) -> rusqlite::Result<()> {
    let removed = conn
        .prepare_cached(
            "DELETE FROM local_channel_unread WHERE peer_id = ?1
         AND message_id IN (SELECT value FROM json_each(?2))",
        )?
        .execute(params![peer_id, to_json(ids)])?;
    if removed > 0 {
        conn.prepare_cached(
            "UPDATE local_channels SET unread_count = MAX(0, unread_count - ?2) WHERE peer_id = ?1",
        )?
        .execute(params![peer_id, removed as i64])?;
    }
    refresh_local_channel_preview(conn, peer_id)
}

fn refresh_local_channel_preview(conn: &Connection, peer_id: i64) -> rusqlite::Result<()> {
    let latest_live: Option<(String, String, i64)> = conn
        .prepare_cached(
            "SELECT text, kind, date, entities FROM messages
             WHERE peer_id = ?1 AND deleted = 0
             ORDER BY id DESC LIMIT 1",
        )?
        .query_row([peer_id], |r| {
            let raw_text = row_str(r, 0)?;
            let kind: String = r.get(1)?;
            let date: i64 = r.get(2)?;
            Ok((mask_cached_preview(raw_text, row_str(r, 3)?), kind, date))
        })
        .optional()?;
    if let Some((text, kind, date)) = latest_live {
        let preview = if text.is_empty() { kind } else { text };
        conn.prepare_cached(
            "UPDATE local_channels SET last_text = ?2, preview_unverified = 0, last_date = ?3 WHERE peer_id = ?1",
        )?
        .execute(params![peer_id, preview, date])?;
    } else {
        conn.prepare_cached(
            "UPDATE local_channels SET last_text = '', preview_unverified = 0, last_date = 0 WHERE peer_id = ?1",
        )?
        .execute([peer_id])?;
    }
    Ok(())
}

fn to_json<T: Serialize>(items: &[T]) -> String {
    if items.is_empty() {
        return "[]".to_owned();
    }
    serde_json::to_string(items).unwrap_or_else(|_| "[]".to_owned())
}

fn encode_reactions(reactions: &[Reaction]) -> String {
    if reactions.is_empty() {
        return String::new();
    }
    serde_json::to_string(reactions).unwrap_or_default()
}

fn decode_reactions(text: &str) -> Vec<Reaction> {
    if text.is_empty() {
        return Vec::new();
    }
    serde_json::from_str(text).unwrap_or_default()
}

fn decode_entities(raw: &str) -> Vec<Entity> {
    if raw.is_empty() || raw == "[]" {
        return Vec::new();
    }
    serde_json::from_str(raw).unwrap_or_default()
}

/// Cached metadata may be malformed even when SQLite's page checks pass.
/// Preview-only projections must not mistake invalid metadata for no spoilers.
fn mask_cached_preview(text: &str, raw_entities: &str) -> String {
    serde_json::from_str::<Vec<Entity>>(raw_entities)
        .map(|entities| mask_spoiler_text(text, &entities))
        .unwrap_or_else(|_| "Сообщение".to_owned())
}

#[cfg(test)]
fn muted_and_title_checked(
    conn: &Connection,
    peer_id: i64,
) -> rusqlite::Result<(Option<bool>, Option<String>)> {
    let (muted, title, _) = muted_title_and_photo_checked(conn, peer_id)?;
    Ok((muted, title))
}

/// Read all notification metadata in one query while holding the cache lock.
pub fn muted_title_and_photo_checked(
    conn: &Connection,
    peer_id: i64,
) -> rusqlite::Result<(Option<bool>, Option<String>, Option<String>)> {
    let row = conn
        .prepare_cached(
            "SELECT muted, mute_until, title, photo_id FROM dialogs WHERE peer_id = ?1",
        )?
        .query_row([peer_id], |row| {
            Ok((
                row.get::<_, bool>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
            ))
        })
        .optional()?;
    let now = unix_now();
    Ok(match row {
        Some((muted, mute_until, title, photo_id)) => {
            let effective_muted = if mute_until > 0 {
                mute_until > now
            } else {
                muted
            };
            (
                Some(effective_muted),
                (!title.is_empty()).then_some(title),
                photo_id.filter(|s| !s.is_empty()),
            )
        }
        None => (None, None, None),
    })
}

#[cfg(test)]
fn muted_and_title(conn: &Connection, peer_id: i64) -> (Option<bool>, Option<String>) {
    muted_and_title_checked(conn, peer_id).unwrap_or((Some(true), None))
}

pub fn set_muted(conn: &Connection, peer_id: i64, muted: bool) -> rusqlite::Result<()> {
    let mute_until = if muted { i32::MAX as i64 } else { 0 };
    conn.prepare_cached(
        "UPDATE dialogs SET muted = ?2, mute_until = ?3, live_rev = live_rev + 1 WHERE peer_id = ?1",
    )?
    .execute(params![peer_id, muted, mute_until])?;
    Ok(())
}

/// Maximum of the durable watermark (including snapshots), cached dialog,
/// and legacy receipt history. Each source is an indexed probe in the same
/// statement/snapshot. Legacy receipt IDs are clamped to Telegram's i32 range.
pub(crate) fn read_outbox_floor(conn: &Connection, peer_id: i64) -> rusqlite::Result<i32> {
    conn.prepare_cached(
        "SELECT MAX(0,
             COALESCE((SELECT max_id FROM outbox_watermarks WHERE peer_id = ?1), 0),
             COALESCE((SELECT read_outbox FROM dialogs WHERE peer_id = ?1), 0),
             MIN(2147483647, COALESCE((SELECT MAX(max_id) FROM read_receipts WHERE peer_id = ?1), 0)))",
    )?
    .query_row([peer_id], |r| r.get(0))
}

/// Records that the other side read own messages up to `max_id`.
/// Returns `true` only when the stored watermark strictly advanced.
pub(crate) fn set_read_outbox_checked(
    conn: &Connection,
    peer_id: i64,
    max_id: i32,
) -> rusqlite::Result<bool> {
    atomic_write(conn, |conn| {
        let floor = read_outbox_floor(conn, peer_id)?;
        let max_id = floor.max(max_id);
        if max_id > 0 {
            conn.prepare_cached(
                "INSERT INTO outbox_watermarks (peer_id, max_id) VALUES (?1, ?2)
                 ON CONFLICT(peer_id) DO UPDATE SET max_id = excluded.max_id
                 WHERE outbox_watermarks.max_id < excluded.max_id",
            )?
            .execute(params![peer_id, max_id])?;
        }
        let changed = conn
            .prepare_cached(
                "UPDATE dialogs SET read_outbox = ?2, live_rev = live_rev + 1 WHERE peer_id = ?1 AND read_outbox < ?2",
            )?
            .execute(params![peer_id, max_id])?;
        Ok(changed > 0)
    })
}

/// Records that the other side read own messages up to `max_id`.
pub fn set_read_outbox(conn: &Connection, peer_id: i64, max_id: i32) -> rusqlite::Result<()> {
    let _ = set_read_outbox_checked(conn, peer_id, max_id)?;
    Ok(())
}

/// The cached "read by the other side" watermark of one dialog; `None` when
/// the chat has no cached row (it was never listed on this device). Read by
/// `chats::history` before refreshing the value from the server.
pub(crate) fn dialog_read_outbox(conn: &Connection, peer_id: i64) -> rusqlite::Result<Option<i32>> {
    conn.prepare_cached("SELECT read_outbox FROM dialogs WHERE peer_id = ?1")?
        .query_row([peer_id], |row| row.get(0))
        .optional()
}

/// The shared row mapping of the dialog queries (presence is live-only, so
/// rows loaded from disk never carry it).
fn map_dialog_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<DialogRow> {
    let raw_muted: bool = row.get(13)?;
    let mute_until: i64 = row.get(23)?;
    let effective_muted = if mute_until > 0 {
        mute_until > unix_now()
    } else {
        raw_muted
    };
    Ok(DialogRow {
        id: row.get(0)?,
        kind: row.get(1)?,
        title: row.get(2)?,
        last_text: row.get(3)?,
        last_date: row.get(4)?,
        last_outgoing: row.get(5)?,
        unread: row.get(6)?,
        unread_mark: row.get(20)?,
        pinned: row.get(7)?,
        server_pinned: row.get(21)?,
        server_pin_order: row.get(24)?,
        archived: row.get(8)?,
        photo_id: row.get(9)?,
        read_outbox: row.get(10)?,
        read_inbox_max_id: row.get(22)?,
        unread_reactions: row.get(11)?,
        last_id: row.get(12)?,
        muted: effective_muted,
        mute_until,
        contact: row.get(14)?,
        bot: row.get(15)?,
        local_pin_order: row.get(16)?,
        last_sender_id: row.get(17)?,
        last_reply_to_id: row.get(18)?,
        last_reply_sender_id: row.get(19)?,
        presence: None,
    })
}

const DIALOG_COLUMNS: &str =
    "peer_id, kind, title, CASE WHEN preview_unverified != 0 THEN 'Сообщение' ELSE last_text END, last_date, last_outgoing, unread, pinned, archived, photo_id,
     read_outbox, unread_reactions, last_id, muted, contact, bot, local_pin_order, last_sender_id,
     last_reply_to_id,
     CASE
         WHEN dialogs.last_outgoing = 0 AND dialogs.last_reply_to_id IS NOT NULL THEN
             (SELECT sender_id FROM messages
              WHERE peer_id = dialogs.peer_id AND id = dialogs.last_reply_to_id AND outgoing = 0)
     END,
     unread_mark, server_pinned, read_inbox_max_id, mute_until, server_pin_order";

pub fn load_dialogs(conn: &Connection) -> rusqlite::Result<Vec<DialogRow>> {
    let mut stmt = conn.prepare_cached(&format!(
        "SELECT {DIALOG_COLUMNS} FROM dialogs ORDER BY position"
    ))?;
    stmt.query_map([], map_dialog_row)?.collect()
}

/// Read at most 500 distinct keys in request order, skipping cache misses.
/// Reuse the unique peer_id index and statement even for a sparse selection.
pub fn load_dialogs_by_id(conn: &Connection, peer_ids: &[i64]) -> rusqlite::Result<Vec<DialogRow>> {
    if peer_ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut stmt = conn.prepare_cached(&format!(
        "SELECT {DIALOG_COLUMNS} FROM dialogs WHERE peer_id = ?1"
    ))?;
    let mut seen = std::collections::HashSet::new();
    let mut dialogs = Vec::new();
    for id in peer_ids
        .iter()
        .copied()
        .filter(|id| seen.insert(*id))
        .take(500)
    {
        if let Some(row) = stmt.query_row([id], map_dialog_row).optional()? {
            dialogs.push(row);
        }
    }
    Ok(dialogs)
}

pub fn load_dialogs_page(
    conn: &Connection,
    offset: usize,
    limit: usize,
) -> rusqlite::Result<Vec<DialogRow>> {
    let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
    let offset_i64 = i64::try_from(offset).unwrap_or(i64::MAX);
    let mut stmt = conn.prepare_cached(&format!(
        "SELECT {DIALOG_COLUMNS} FROM dialogs ORDER BY position LIMIT ?1 OFFSET ?2"
    ))?;
    stmt.query_map(params![limit_i64, offset_i64], map_dialog_row)?
        .collect()
}

#[cfg(test)]
pub fn load_dialogs_bounded(conn: &Connection, limit: usize) -> rusqlite::Result<Vec<DialogRow>> {
    load_dialogs_page(conn, 0, limit)
}

pub fn search_dialogs(
    conn: &Connection,
    query: &str,
    limit: usize,
) -> rusqlite::Result<Vec<DialogRow>> {
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(Vec::new());
    }
    let max_hits = limit.clamp(1, 500);
    // Common queries can fill a page immediately. Return those hits directly.
    // Once there are enough misses, switch to a title-only scan so sparse
    // queries do not load every preview and look up every reply sender.
    let mut out = Vec::new();
    let mut misses = 0;
    let mut full = conn.prepare_cached(&format!(
        "SELECT {DIALOG_COLUMNS}, position FROM dialogs ORDER BY position"
    ))?;
    let position_index = full.column_count() - 1;
    let mut rows = full.query([])?;
    let cursor = loop {
        let Some(row) = rows.next()? else {
            return Ok(out);
        };
        let title = row.get_ref(2)?.as_str()?;
        if title.to_lowercase().contains(&needle) {
            out.push(map_dialog_row(row)?);
            if out.len() == max_hits {
                return Ok(out);
            }
        } else {
            misses += 1;
            if misses == 12 {
                break row.get::<_, i64>(position_index)?;
            }
        }
    };
    drop(rows);
    let mut stmt = conn.prepare_cached(
        "SELECT position, title FROM dialogs WHERE position > ?1 ORDER BY position",
    )?;
    let mut rows = stmt.query([cursor])?;
    let mut matches: Vec<i64> = Vec::new();
    while let Some(row) = rows.next()? {
        let title = row.get_ref(1)?.as_str()?;
        if title.to_lowercase().contains(&needle) {
            matches.push(row.get(0)?);
            if out.len() + matches.len() >= max_hits {
                break;
            }
        }
    }
    if matches.is_empty() {
        return Ok(out);
    }
    let mut hits = conn.prepare_cached(&format!(
        "SELECT {DIALOG_COLUMNS} FROM dialogs
         WHERE position IN (SELECT value FROM json_each(?1)) ORDER BY position"
    ))?;
    for hit in hits.query_map([to_json(&matches)], map_dialog_row)? {
        out.push(hit?);
    }
    Ok(out)
}

/// The locally kept removed chats, in their settled (tail) order. The last
/// page of a full resync appends them so the window's list shows them right
/// away — without waiting for a restart.
pub fn load_removed(conn: &Connection) -> rusqlite::Result<Vec<DialogRow>> {
    let mut stmt = conn.prepare_cached(&format!(
        "SELECT {DIALOG_COLUMNS} FROM dialogs WHERE removed = 1 ORDER BY position"
    ))?;
    stmt.query_map([], map_dialog_row)?.collect()
}

pub(crate) fn resolve_dialog_reply_senders(
    conn: &Connection,
    rows: &mut [DialogRow],
) -> rusqlite::Result<()> {
    let mut stmt = conn.prepare_cached(
        "SELECT sender_id FROM messages WHERE peer_id = ?1 AND id = ?2 AND outgoing = 0",
    )?;
    for row in rows {
        row.last_reply_sender_id = match (row.last_outgoing, row.last_reply_to_id) {
            (false, Some(reply)) => stmt
                .query_row(params![row.id, reply], |item| item.get(0))
                .optional()?
                .flatten(),
            _ => None,
        };
    }
    Ok(())
}

pub fn clear_unread(conn: &Connection, peer_id: i64) -> rusqlite::Result<()> {
    conn.prepare_cached(
        "UPDATE dialogs SET unread = 0, unread_mark = 0, live_rev = live_rev + 1 WHERE peer_id = ?1",
    )?
    .execute([peer_id])?;
    Ok(())
}

/// Returns `(highest_positive_msg_id, current_live_rev)` for `peer_id` before
/// marking read, so OS notifications clear strictly up to the read watermark
/// and the local unread reset never clobbers a message that arrived mid-RPC.
pub fn dialog_read_snapshot(
    conn: &Connection,
    peer_id: i64,
) -> rusqlite::Result<(Option<i32>, Option<i64>)> {
    let max_id: Option<i32> = conn
        .prepare_cached(
            "SELECT MAX(id) FROM (
                SELECT last_id AS id FROM dialogs WHERE peer_id = ?1
                UNION ALL
                SELECT MAX(id) AS id FROM messages WHERE peer_id = ?1
            )",
        )?
        .query_row([peer_id], |row| row.get(0))?;
    let live_rev: Option<i64> = conn
        .prepare_cached("SELECT live_rev FROM dialogs WHERE peer_id = ?1")?
        .query_row([peer_id], |row| row.get(0))
        .optional()?;
    Ok((max_id.filter(|&id| id > 0), live_rev))
}

/// Clears local unread state and updates `ghost_read` in one atomic transaction,
/// conditional on `dialogs.live_rev` still matching `expected_live_rev` so a
/// message that arrived during the async `mark_read` RPC keeps its new badge.
pub fn clear_unread_if_rev(
    conn: &Connection,
    peer_id: i64,
    expected_live_rev: Option<i64>,
    ghost_read: bool,
) -> rusqlite::Result<bool> {
    atomic_write(conn, |conn| {
        let updated = match expected_live_rev {
            Some(rev) => conn
                .prepare_cached(
                    "UPDATE dialogs
                     SET unread = 0, unread_mark = 0, ghost_read = ?3, live_rev = live_rev + 1
                     WHERE peer_id = ?1 AND live_rev = ?2",
                )?
                .execute(params![peer_id, rev, ghost_read])?,
            // An uncached chat has no revision. Preserve a local read across
            // pagination only if the row is STILL absent in this transaction.
            None => {
                let appeared = conn
                    .prepare_cached("SELECT 1 FROM dialogs WHERE peer_id = ?1")?
                    .exists([peer_id])?;
                if !appeared {
                    write_ghost_marker(conn, peer_id, ghost_read)?;
                }
                return Ok(!appeared);
            }
        };
        if updated > 0 {
            write_ghost_marker(conn, peer_id, ghost_read)?;
        }
        Ok(updated > 0)
    })
}

/// Marks whether the chat's zero unread is a local ghost-mode truth the
/// server does not know about (see `save_dialogs`' resync preservation).
pub fn set_ghost_read(conn: &Connection, peer_id: i64, on: bool) -> rusqlite::Result<()> {
    atomic_write(conn, |conn| {
        conn.prepare_cached("UPDATE dialogs SET ghost_read = ?2 WHERE peer_id = ?1")?
            .execute(params![peer_id, on])?;
        write_ghost_marker(conn, peer_id, on)
    })
}

// The durable side table survives multi-page resyncs that temporarily remove a dialog.
fn write_ghost_marker(conn: &Connection, peer_id: i64, on: bool) -> rusqlite::Result<()> {
    let sql = if on {
        "INSERT OR REPLACE INTO ghost_read_peers (peer_id) VALUES (?1)"
    } else {
        "DELETE FROM ghost_read_peers WHERE peer_id = ?1"
    };
    conn.prepare_cached(sql)?.execute([peer_id])?;
    Ok(())
}

/// Incoming messages move the cached unread counter — the tray reads it
/// while the window is closed. A new message also ends any ghost-read
/// state: the chat is genuinely unread again. No row means the chat is not
/// cached yet; the next dialog sync brings it with the server's count.
pub fn bump_unread(conn: &Connection, peer_id: i64, delta: i32) -> rusqlite::Result<()> {
    atomic_write(conn, |conn| {
        conn.prepare_cached(
            "UPDATE dialogs SET unread = MAX(0, unread + ?2), ghost_read = 0, live_rev = live_rev + 1 WHERE peer_id = ?1",
        )?
        .execute(params![peer_id, delta])?;
        conn.prepare_cached("DELETE FROM ghost_read_peers WHERE peer_id = ?1")?
            .execute([peer_id])?;
        Ok(())
    })
}

/// Bumps unread only for incoming message IDs strictly above `dialogs.read_inbox_max_id` (#027).
pub fn bump_unread_above_read_inbox(
    conn: &Connection,
    peer_id: i64,
    msg_ids: &[i32],
) -> rusqlite::Result<i32> {
    if msg_ids.is_empty() {
        return Ok(0);
    }
    let read_max: i32 = conn
        .prepare_cached("SELECT read_inbox_max_id FROM dialogs WHERE peer_id = ?1")?
        .query_row([peer_id], |row| row.get(0))
        .optional()?
        .unwrap_or(0);
    let unique_above: std::collections::HashSet<i32> = msg_ids
        .iter()
        .copied()
        .filter(|&id| id > read_max)
        .collect();
    let delta = unique_above.len() as i32;
    if delta > 0 {
        bump_unread(conn, peer_id, delta)?;
    }
    Ok(delta)
}

/// The user read the chat on another device: the server knows now, so both
/// the counter and the ghost marker reset.
#[cfg(test)]
pub fn note_read_inbox(conn: &Connection, peer_id: i64, still_unread: i32) -> rusqlite::Result<()> {
    note_read_inbox_with_max_id(conn, peer_id, still_unread, 0).map(|_| ())
}

/// Records an inbox read and advances `read_inbox_max_id` monotonically so replayed
/// already-read messages (`id <= max_id`) cannot fabricate false unread badges (#027).
pub fn note_read_inbox_with_max_id(
    conn: &Connection,
    peer_id: i64,
    still_unread: i32,
    max_id: i32,
) -> rusqlite::Result<bool> {
    atomic_write(conn, |conn| {
        // A replay with an older read position cannot describe the remaining
        // count at the newer position. Leave manual and local marks alone too.
        if conn
            .prepare_cached("SELECT 1 FROM dialogs WHERE peer_id = ?1 AND read_inbox_max_id > ?2")?
            .exists(params![peer_id, max_id.max(0)])?
        {
            return Ok(false);
        }
        // A partial read on another device leaves still_unread > 0: keep the
        // badge at the server's count instead of wiping it.
        conn.prepare_cached(
            "UPDATE dialogs
             SET unread = ?2,
                 unread_mark = CASE WHEN ?2 = 0 THEN 0 ELSE unread_mark END,
                 read_inbox_max_id = MAX(read_inbox_max_id, ?3),
                 ghost_read = 0,
                 live_rev = live_rev + 1
             WHERE peer_id = ?1",
        )?
        .execute(params![peer_id, still_unread.max(0), max_id.max(0)])?;
        // The server saw a read, so ghost suppression is over for this peer.
        // Keeping the marker with still_unread > 0 would make the next dialog
        // page force the badge back to zero (P2).
        conn.prepare_cached("DELETE FROM ghost_read_peers WHERE peer_id = ?1")?
            .execute([peer_id])?;
        Ok(true)
    })
}

/// One logged read receipt: the other side read our messages up to `max_id`.
#[derive(Clone, Debug, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ReadReceipt {
    pub max_id: i64,
    pub at: i64,
}

/// A contact's last recorded online status (AyuMode last-seen tracker).
#[derive(Clone, Debug, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct LastSeen {
    pub kind: String,
    pub at: i64,
}

/// Logs that the other side read our messages (AyuMode spy). Capped at 500
/// rows per peer so the history cannot grow without bound.
pub fn log_read_receipt(
    conn: &Connection,
    peer_id: i64,
    max_id: i64,
    at: i64,
) -> rusqlite::Result<()> {
    atomic_write(conn, |conn| {
        conn.prepare_cached("INSERT INTO read_receipts (peer_id, max_id, at) VALUES (?1, ?2, ?3)")?
            .execute(params![peer_id, max_id, at])?;
        conn.prepare_cached(
            "DELETE FROM read_receipts WHERE peer_id = ?1 AND rowid NOT IN (
                 SELECT rowid FROM read_receipts WHERE peer_id = ?1
                 ORDER BY at DESC, rowid DESC LIMIT 500)",
        )?
        .execute([peer_id])?;
        Ok(())
    })
}

/// The logged receipts of a chat, newest first. Rowid breaks timestamp ties
/// in exactly the same order as the retention cap.
pub fn read_receipts(
    conn: &Connection,
    peer_id: i64,
    limit: usize,
) -> rusqlite::Result<Vec<ReadReceipt>> {
    let mut stmt = conn.prepare_cached(
        "SELECT max_id, at FROM read_receipts WHERE peer_id = ?1 ORDER BY at DESC, rowid DESC LIMIT ?2",
    )?;
    stmt.query_map(params![peer_id, limit as i64], |row| {
        Ok(ReadReceipt {
            max_id: row.get(0)?,
            at: row.get(1)?,
        })
    })?
    .collect()
}

/// Records a contact's online status change (AyuMode last-seen tracker).
/// A fuzzy status (recently/week/month/hidden, at=0) must not erase a
/// precise timestamp already recorded — keep the stored precise `at`.
pub fn note_last_seen(
    conn: &Connection,
    peer_id: i64,
    kind: &str,
    at: i64,
) -> rusqlite::Result<()> {
    // For `"online"`, Telegram's `at` is the future expiry timestamp (`was_online` / `expires`),
    // not an activity instant. Clamp to `now` so online expiry never outranks newer real activity.
    let stored_at = if kind == "online" && at > 0 {
        at.min(unix_now())
    } else {
        at.max(0)
    };
    conn.prepare_cached(
        "INSERT INTO last_seen (peer_id, kind, at) VALUES (?1, ?2, ?3)
         ON CONFLICT(peer_id) DO UPDATE SET
            kind = excluded.kind,
            at = CASE
                WHEN excluded.at = 0 THEN last_seen.at
                WHEN excluded.kind != last_seen.kind THEN excluded.at
                WHEN last_seen.at = 0 OR excluded.at > last_seen.at THEN excluded.at
                ELSE last_seen.at
            END",
    )?
    .execute(params![peer_id, kind, stored_at])?;
    Ok(())
}

/// The last recorded online status of a peer, if any. This checked form is
/// the storage API new callers should use: `Ok(None)` is the only miss.
pub fn last_seen_checked(conn: &Connection, peer_id: i64) -> rusqlite::Result<Option<LastSeen>> {
    conn.prepare_cached("SELECT kind, at FROM last_seen WHERE peer_id = ?1")?
        .query_row([peer_id], |row| {
            Ok(LastSeen {
                kind: row.get(0)?,
                at: row.get(1)?,
            })
        })
        .optional()
}

/// Legacy IPC wrapper; migrate its caller to `last_seen_checked` so storage
/// failures are not serialized as an empty history.
#[cfg(test)]
pub fn last_seen(conn: &Connection, peer_id: i64) -> Option<LastSeen> {
    last_seen_checked(conn, peer_id).ok().flatten()
}

/// Approximate user activity inferred from local messages, read receipts, and
/// last-seen records when Telegram only reveals a fuzzy "recently" status.
#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ApproxActivity {
    pub at: i64,
    pub source: String,
    pub chat_title: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub peer_id: Option<i64>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub message_id: Option<i32>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub topic_id: Option<i32>,
    // Actual cached dialog kind, not the broad activity source category.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub peer_kind: Option<String>,
}

/// Return the freshest observation, preserving the existing chat subtitle
/// behavior. Profile history can instead request the freshest actionable
/// event without letting a later presence timestamp hide it.
pub fn approximate_user_activity(
    conn: &Connection,
    user_id: i64,
) -> rusqlite::Result<Option<ApproxActivity>> {
    approximate_user_activity_inner(conn, user_id, true)
}

pub fn approximate_user_action(
    conn: &Connection,
    user_id: i64,
) -> rusqlite::Result<Option<ApproxActivity>> {
    approximate_user_activity_inner(conn, user_id, false)
}

fn approximate_user_activity_inner(
    conn: &Connection,
    user_id: i64,
    include_presence: bool,
) -> rusqlite::Result<Option<ApproxActivity>> {
    let mut best: Option<ApproxActivity> = None;
    let mut consider = |candidate: ApproxActivity| {
        if candidate.at > 0 && best.as_ref().is_none_or(|b| candidate.at > b.at) {
            best = Some(candidate);
        }
    };

    if let Some((at, title, kind, peer_id, message_id, topic_id)) = conn
        .prepare_cached(
            "SELECT m.date, d.title, d.kind, m.peer_id, m.id, m.topic_id
             FROM messages m
             LEFT JOIN dialogs d ON d.peer_id = m.peer_id
             WHERE m.sender_id = ?1
             ORDER BY m.date DESC
             LIMIT 1",
        )?
        .query_row([user_id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, i32>(4)?,
                row.get::<_, Option<i32>>(5)?,
            ))
        })
        .optional()?
    {
        let source = if kind.as_deref() == Some("group") || peer_id != user_id {
            "group".to_owned()
        } else {
            "dm".to_owned()
        };
        consider(ApproxActivity {
            at,
            source,
            chat_title: title,
            peer_id: Some(peer_id),
            message_id: Some(message_id),
            topic_id,
            peer_kind: kind.or_else(|| (peer_id == user_id).then(|| "user".to_owned())),
        });
    }

    let read_at: Option<i64> = conn
        .prepare_cached("SELECT MAX(at) FROM read_receipts WHERE peer_id = ?1")?
        .query_row([user_id], |row| row.get(0))?;
    if let Some(at) = read_at {
        consider(ApproxActivity {
            at,
            source: "read".to_owned(),
            chat_title: None,
            peer_id: Some(user_id),
            message_id: None,
            topic_id: None,
            peer_kind: Some("user".into()),
        });
    }

    if include_presence {
        if let Some(at) = conn
            .prepare_cached("SELECT at FROM last_seen WHERE peer_id = ?1 AND at > 0")?
            .query_row([user_id], |row| row.get::<_, i64>(0))
            .optional()?
        {
            consider(ApproxActivity {
                at,
                source: "online".to_owned(),
                chat_title: None,
                peer_id: None,
                message_id: None,
                topic_id: None,
                peer_kind: None,
            });
        }
    }

    Ok(best)
}

/// The manual unread mark: a marked chat counts at least one message;
/// unmarking clears it. Persisted so the tray total knows the mark even
/// with the window closed.
pub fn mark_dialog_unread(conn: &Connection, peer_id: i64, on: bool) -> rusqlite::Result<()> {
    atomic_write(conn, |conn| {
        conn.prepare_cached(
            "UPDATE dialogs
             SET unread = CASE WHEN ?2 THEN MAX(unread, 1) ELSE 0 END,
                 unread_mark = ?2,
                 live_rev = live_rev + 1
             WHERE peer_id = ?1",
        )?
        .execute(params![peer_id, on])?;
        if on {
            // An explicit unread mark outranks ghost-read suppression: without
            // this the next dialog page would zero the badge again.
            conn.prepare_cached("UPDATE dialogs SET ghost_read = 0 WHERE peer_id = ?1")?
                .execute([peer_id])?;
            conn.prepare_cached("DELETE FROM ghost_read_peers WHERE peer_id = ?1")?
                .execute([peer_id])?;
        }
        Ok(())
    })
}

/// The archive move, cached locally so the tray total (which skips archived
/// chats) follows the UI action before the next dialog sync.
pub fn set_archived(conn: &Connection, peer_id: i64, archived: bool) -> rusqlite::Result<()> {
    set_dialog_archived(conn, peer_id, archived)
}

/// Unread messages in unmuted, unarchived dialogs: the tray and title-bar
/// number. Muted and archived chats stay out of it, exactly like the
/// frontend's own badge sum.
pub fn unread_unmuted(conn: &Connection) -> rusqlite::Result<u32> {
    let now = unix_now();
    conn.prepare_cached(
        "SELECT COALESCE(SUM(CASE WHEN unread_mark != 0 THEN MAX(unread, 1) ELSE unread END), 0) FROM dialogs
         WHERE archived = 0
           AND (unread != 0 OR unread_mark != 0)
           AND ((mute_until > 0 AND mute_until <= ?1) OR (mute_until = 0 AND muted = 0))",
    )?
    .query_row([now], |row| {
        let sum = row.get::<_, i64>(0)?.max(0);
        Ok(u32::try_from(sum).unwrap_or(u32::MAX))
    })
}

pub fn save_messages(conn: &mut Connection, rows: &[MessageRow]) -> rusqlite::Result<()> {
    let tx = conn.transaction()?;
    save_messages_inner(&tx, rows)?;
    tx.commit()
}

#[derive(Clone, Copy)]
struct EditGuard {
    deleted: bool,
    edited: bool,
    edit_date: Option<i64>,
    local_rev: i64,
}

fn edit_guard(conn: &Connection, peer_id: i64, id: i32) -> rusqlite::Result<Option<EditGuard>> {
    conn.prepare_cached(
        "SELECT edited, edit_date, local_rev, deleted FROM messages WHERE peer_id = ?1 AND id = ?2",
    )?
    .query_row(params![peer_id, id], |row| {
        Ok(EditGuard {
            edited: row.get(0)?,
            edit_date: row.get(1)?,
            local_rev: row.get(2)?,
            deleted: row.get(3)?,
        })
    })
    .optional()
}

/// Returns true when an incoming message snapshot is stale relative to the cached row
/// and must not overwrite ANY content/attachment fields (#003, #004).
/// When `is_live` is true (live push update in PTS order), an equal `edit_date` is allowed
/// so two edits within the same second both land in arrival order and advance `local_rev`.
/// When `is_live` is false (history snapshot), an equal `edit_date` cannot beat a cached
/// live edit (`local_rev > 0`).
fn is_stale_edit_for(
    g: &EditGuard,
    incoming_edited: bool,
    incoming_edit_date: Option<i64>,
    is_live: bool,
) -> bool {
    match (incoming_edit_date, g.edit_date) {
        (Some(inc), Some(old)) => {
            if inc < old {
                true
            } else if inc == old {
                !is_live && g.local_rev > 0
            } else {
                false
            }
        }
        (Some(_), None) => false,
        (None, Some(_)) => true,
        (None, None) => {
            if is_live {
                g.edited && !incoming_edited
            } else {
                g.local_rev > 0 || (g.edited && !incoming_edited)
            }
        }
    }
}

/// Resolve a replay from durable state even when the account's default
/// changed after the original deletion. Non-channel IDs are account-wide.
pub(crate) fn deletion_choices(
    conn: &Connection,
    peer_id: Option<i64>,
    ids: &[i32],
) -> rusqlite::Result<std::collections::HashMap<i32, bool>> {
    if ids.is_empty() {
        return Ok(std::collections::HashMap::new());
    }
    let encoded = serde_json::to_string(ids)
        .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
    // Drive the retained-row lookup from the short ID list. A nullable
    // peer filter alone can make SQLite scan entire dialog ranges.
    let mut stmt = conn.prepare_cached(
        "WITH requested(id) AS (SELECT DISTINCT value FROM json_each(?1)),
         candidates(id, keep_locally) AS (
             SELECT message_id, keep_locally FROM message_tombstones
             WHERE message_id IN requested
               AND ((?2 IS NOT NULL AND (peer_id = ?2 OR (peer_id = 0 AND ?2 > ?3)))
                 OR (?2 IS NULL AND peer_id > ?3))
             UNION ALL
             SELECT m.id, 1 FROM requested r CROSS JOIN messages m
             WHERE m.id = r.id AND m.deleted = 1
               AND (m.peer_id = ?2 OR (?2 IS NULL AND m.peer_id > ?3))
         )
         SELECT id, MAX(keep_locally) FROM candidates GROUP BY id",
    )?;
    let rows = stmt.query_map(params![encoded, peer_id, CHANNEL_ID_CEILING], |row| {
        Ok((row.get(0)?, row.get(1)?))
    })?;
    // A retained copy takes precedence over an older wildcard tombstone.
    rows.collect()
}

#[derive(Clone, Copy)]
struct DeletionMarker {
    keep: bool,
    at: i64,
}

fn deletion_marker(
    conn: &Connection,
    peer_id: i64,
    id: i32,
) -> rusqlite::Result<Option<DeletionMarker>> {
    conn.prepare_cached(
        "SELECT MAX(keep_locally), MIN(deleted_at) FROM message_tombstones
         WHERE message_id = ?2
           AND (peer_id = ?1 OR (peer_id = 0 AND ?1 > ?3)) HAVING COUNT(*) > 0",
    )?
    .query_row(params![peer_id, id, CHANNEL_ID_CEILING], |r| {
        Ok(DeletionMarker {
            keep: r.get(0)?,
            at: r.get(1)?,
        })
    })
    .optional()
}

#[cfg(test)]
fn is_tombstoned(conn: &Connection, peer_id: i64, id: i32) -> rusqlite::Result<bool> {
    Ok(deletion_marker(conn, peer_id, id)?.is_some())
}

/// Outcome of a message-save pass: which rows were actually accepted by the DB vs rejected
/// (tombstoned or stale edit), so preview updates and UI events never reflect dropped rows (#002).
pub struct SaveMessagesOutcome {
    /// Index into the input slice, and whether the key existed before the write.
    pub accepted: Vec<(usize, bool)>,
    pub rejected: std::collections::HashSet<(i64, i32)>,
}

/// Live-push message save: breaks same-second `edit_date` ties by advancing `local_rev` (#004),
/// guards all fields including attachments on stale edits (#003), and returns accepted/rejected sets (#002).
pub fn save_messages_live_inner(
    conn: &Connection,
    rows: &[MessageRow],
) -> rusqlite::Result<SaveMessagesOutcome> {
    save_messages_impl(conn, rows, MessageSource::Live, None)
}

pub(crate) fn save_live_edit_inner(
    conn: &Connection,
    row: &MessageRow,
) -> rusqlite::Result<SaveMessagesOutcome> {
    save_messages_impl(conn, std::slice::from_ref(row), MessageSource::Edit, None)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum MessageSource {
    Snapshot,
    Live,
    Edit,
}

/// The upsert without its own transaction, so a whole update batch can
/// replay many operations inside ONE transaction. Deletion markers also
/// cover older history pages that arrive after this transaction.
pub fn save_messages_inner(conn: &Connection, rows: &[MessageRow]) -> rusqlite::Result<()> {
    let _ = save_messages_impl(conn, rows, MessageSource::Snapshot, None)?;
    Ok(())
}

/// A history page may overlap itself. Keep one index per message and fill
/// in its write guards in bulk, without copying even the duplicate rows.
struct HistoryEntry {
    winner: usize,
    marker: Option<DeletionMarker>,
    guard: Option<EditGuard>,
    translation_source_matches: bool,
}

type HistoryPage = std::collections::HashMap<(i64, i32), HistoryEntry>;

// The statement binds borrowed text synchronously. Reuse a single allocation
// for rich messages instead of allocating a String per row.
fn encode_entities<'a>(entities: &[Entity], buffer: &'a mut Vec<u8>) -> &'a str {
    if entities.is_empty() {
        return "[]";
    }
    buffer.clear();
    if serde_json::to_writer(&mut *buffer, entities).is_err() {
        return "[]";
    }
    std::str::from_utf8(buffer).unwrap_or("[]")
}

type PreloadedGuards =
    std::collections::HashMap<(i64, i32), (Option<DeletionMarker>, Option<EditGuard>)>;

fn preload_message_guards(
    conn: &Connection,
    rows: &[MessageRow],
) -> rusqlite::Result<PreloadedGuards> {
    let mut by_peer: std::collections::HashMap<i64, Vec<i32>> = std::collections::HashMap::new();
    for row in rows {
        by_peer.entry(row.peer_id).or_default().push(row.id);
    }
    let mut out = PreloadedGuards::with_capacity(rows.len());
    let mut tomb_stmt = conn.prepare_cached(
        "SELECT message_id, MAX(keep_locally), MIN(deleted_at) FROM message_tombstones
         WHERE (peer_id = ?1 OR (peer_id = 0 AND ?1 > ?2))
           AND message_id IN (SELECT value FROM json_each(?3))
         GROUP BY message_id",
    )?;
    let mut guard_stmt = conn.prepare_cached(
        "SELECT id, edited, edit_date, local_rev, deleted FROM messages
         WHERE peer_id = ?1 AND id IN (SELECT value FROM json_each(?2))",
    )?;
    for (peer_id, mut ids) in by_peer {
        ids.sort_unstable();
        ids.dedup();
        for &id in &ids {
            out.insert((peer_id, id), (None, None));
        }
        let encoded = to_json(&ids);
        let mut markers = tomb_stmt.query(params![peer_id, CHANNEL_ID_CEILING, encoded])?;
        while let Some(row) = markers.next()? {
            let id: i32 = row.get(0)?;
            if let Some(slot) = out.get_mut(&(peer_id, id)) {
                slot.0 = Some(DeletionMarker {
                    keep: row.get(1)?,
                    at: row.get(2)?,
                });
            }
        }
        let mut guards = guard_stmt.query(params![peer_id, encoded])?;
        while let Some(row) = guards.next()? {
            let id: i32 = row.get(0)?;
            if let Some(slot) = out.get_mut(&(peer_id, id)) {
                slot.1 = Some(EditGuard {
                    edited: row.get(1)?,
                    edit_date: row.get(2)?,
                    local_rev: row.get(3)?,
                    deleted: row.get(4)?,
                });
            }
        }
    }
    Ok(out)
}

fn save_messages_impl(
    conn: &Connection,
    rows: &[MessageRow],
    source: MessageSource,
    page: Option<&HistoryPage>,
) -> rusqlite::Result<SaveMessagesOutcome> {
    if rows.is_empty() {
        return Ok(SaveMessagesOutcome {
            accepted: Vec::new(),
            rejected: Default::default(),
        });
    }
    let mut preloaded = if page.is_none() && rows.len() > 1 {
        Some(preload_message_guards(conn, rows)?)
    } else {
        None
    };
    // Upsert: a fresh network row must not clobber the local anti-delete
    // bookkeeping (deleted, deleted_at) nor overwrite a fresher
    // cached edit or resurrect a tombstoned deletion.
    let mut stmt = conn.prepare_cached(
            "INSERT INTO messages (
                peer_id, id, sender_id, sender_name, date, text, kind, outgoing, edited,
                image_w, image_h, file_name, file_size, playable, grouped_id, reactions,
                reply_to_id, entities, web, duration, ephemeral, deleted, deleted_at, media_path, stripped,
                fwd_name, fwd_date, poll_json, poll_id, comments, replies_count, invert_media, forwards,
                reply_markup_json, rich_content_json, export_protected, topic_id, edit_date, local_rev, service_json, media_spoiler, media_identity, todo_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16,
                     ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30, ?31, ?32, ?33, ?34, ?35, ?36, ?37, ?38, ?39, ?40, ?41, ?42, ?43)
             ON CONFLICT(peer_id, id) DO UPDATE SET
                sender_id = excluded.sender_id,
                sender_name = excluded.sender_name,
                date = excluded.date,
                text = excluded.text,
                kind = excluded.kind,
                outgoing = excluded.outgoing,
                edited = excluded.edited,
                edit_date = excluded.edit_date,
                local_rev = CASE
                    WHEN excluded.local_rev > 0 THEN MAX(messages.local_rev + 1, excluded.local_rev)
                    WHEN excluded.edit_date IS NOT NULL
                     AND excluded.edit_date > COALESCE(messages.edit_date, 0)
                    THEN 0
                    ELSE messages.local_rev
                END,
                image_w = excluded.image_w,
                image_h = excluded.image_h,
                file_name = excluded.file_name,
                file_size = excluded.file_size,
                playable = excluded.playable,
                grouped_id = excluded.grouped_id,
                reactions = excluded.reactions,
                reply_to_id = excluded.reply_to_id,
                entities = excluded.entities,
                web = excluded.web,
                duration = excluded.duration,
                ephemeral = excluded.ephemeral,
                deleted = messages.deleted,
                deleted_at = messages.deleted_at,
                media_identity = CASE
                    WHEN messages.deleted = 1 THEN COALESCE(messages.media_identity, excluded.media_identity)
                    ELSE excluded.media_identity
                END,
                media_path = CASE WHEN messages.deleted = 0 AND (
                    (messages.media_identity IS NOT NULL AND excluded.media_identity IS NOT NULL AND messages.media_identity IS NOT excluded.media_identity)
                    OR messages.kind IS NOT excluded.kind
                    OR messages.image_w IS NOT excluded.image_w
                    OR messages.image_h IS NOT excluded.image_h
                    OR messages.file_name IS NOT excluded.file_name
                    OR messages.file_size IS NOT excluded.file_size
                    OR messages.playable IS NOT excluded.playable
                    OR messages.grouped_id IS NOT excluded.grouped_id
                    OR messages.duration IS NOT excluded.duration
                    OR messages.ephemeral IS NOT excluded.ephemeral
                ) THEN NULL ELSE messages.media_path END,
                stripped = CASE
                    WHEN messages.deleted = 1 THEN messages.stripped
                    WHEN (
                        (messages.media_identity IS NOT NULL AND excluded.media_identity IS NOT NULL AND messages.media_identity IS NOT excluded.media_identity)
                        OR messages.kind IS NOT excluded.kind
                        OR messages.image_w IS NOT excluded.image_w
                        OR messages.image_h IS NOT excluded.image_h
                        OR messages.file_name IS NOT excluded.file_name
                        OR messages.file_size IS NOT excluded.file_size
                        OR messages.playable IS NOT excluded.playable
                        OR messages.grouped_id IS NOT excluded.grouped_id
                        OR messages.duration IS NOT excluded.duration
                        OR messages.ephemeral IS NOT excluded.ephemeral
                    ) THEN excluded.stripped
                    ELSE COALESCE(excluded.stripped, messages.stripped)
                END,
                fwd_name = COALESCE(NULLIF(excluded.fwd_name, ''), messages.fwd_name),
                fwd_date = CASE WHEN excluded.fwd_date = 0 THEN messages.fwd_date ELSE excluded.fwd_date END,
                poll_json = COALESCE(excluded.poll_json, messages.poll_json),
                poll_id = COALESCE(excluded.poll_id, messages.poll_id),
                comments = excluded.comments,
                replies_count = excluded.replies_count,
                invert_media = excluded.invert_media,
                forwards = excluded.forwards,
                reply_markup_json = excluded.reply_markup_json,
                rich_content_json = excluded.rich_content_json,
                export_protected = COALESCE(excluded.export_protected, messages.export_protected),
                topic_id = COALESCE(excluded.topic_id, messages.topic_id),
                service_json = COALESCE(excluded.service_json, messages.service_json),
                media_spoiler = excluded.media_spoiler,
                todo_json = excluded.todo_json
             WHERE messages.sender_id IS NOT excluded.sender_id
                OR messages.sender_name IS NOT excluded.sender_name
                OR messages.date IS NOT excluded.date
                OR messages.text IS NOT excluded.text
                OR messages.kind IS NOT excluded.kind
                OR messages.outgoing IS NOT excluded.outgoing
                OR messages.edited IS NOT excluded.edited
                OR messages.edit_date IS NOT excluded.edit_date
                OR excluded.local_rev > 0
                OR messages.image_w IS NOT excluded.image_w
                OR messages.image_h IS NOT excluded.image_h
                OR messages.file_name IS NOT excluded.file_name
                OR messages.file_size IS NOT excluded.file_size
                OR messages.playable IS NOT excluded.playable
                OR messages.grouped_id IS NOT excluded.grouped_id
                OR messages.reactions IS NOT excluded.reactions
                OR messages.reply_to_id IS NOT excluded.reply_to_id
                OR messages.entities IS NOT excluded.entities
                OR messages.web IS NOT excluded.web
                OR messages.duration IS NOT excluded.duration
                OR messages.ephemeral IS NOT excluded.ephemeral
                 OR messages.stripped IS NOT COALESCE(excluded.stripped, messages.stripped)
                OR messages.fwd_name IS NOT COALESCE(NULLIF(excluded.fwd_name, ''), messages.fwd_name)
                OR messages.fwd_date IS NOT (CASE WHEN excluded.fwd_date = 0 THEN messages.fwd_date ELSE excluded.fwd_date END)
                OR messages.poll_json IS NOT COALESCE(excluded.poll_json, messages.poll_json)
                OR messages.poll_id IS NOT COALESCE(excluded.poll_id, messages.poll_id)
                OR messages.comments IS NOT excluded.comments
                OR messages.replies_count IS NOT excluded.replies_count
                OR messages.invert_media IS NOT excluded.invert_media
                OR messages.forwards IS NOT excluded.forwards
                OR messages.reply_markup_json IS NOT excluded.reply_markup_json
                OR messages.rich_content_json IS NOT excluded.rich_content_json
                OR messages.export_protected IS NOT COALESCE(excluded.export_protected, messages.export_protected)
                OR messages.topic_id IS NOT COALESCE(excluded.topic_id, messages.topic_id)
                OR messages.service_json IS NOT COALESCE(excluded.service_json, messages.service_json)
                OR messages.media_spoiler IS NOT excluded.media_spoiler
                OR messages.media_identity IS NOT excluded.media_identity
                OR messages.todo_json IS NOT excluded.todo_json",
        )?;
    // A trimmed source leaves no baseline against which a refetched edit can
    // be compared. Only reuse translations when the old source still matches.
    let mut invalidate_tr = conn.prepare_cached(
        "DELETE FROM translations_cache
         WHERE peer_id = ?1 AND message_id = ?2
           AND NOT EXISTS (
               SELECT 1 FROM messages m
               WHERE m.peer_id = ?1 AND m.id = ?2
                 AND m.text IS ?3 AND m.entities IS ?4
           )",
    )?;
    let mut stale_meta_stmt = conn.prepare_cached(
        "UPDATE messages SET
            fwd_name = COALESCE(NULLIF(?3, ''), fwd_name),
            fwd_date = CASE WHEN ?4 = 0 THEN fwd_date ELSE ?4 END,
            comments = MAX(comments, ?5),
            replies_count = MAX(replies_count, ?6),
            forwards = MAX(forwards, ?7),
            export_protected = COALESCE(?8, export_protected),
            topic_id = COALESCE(?9, topic_id)
         WHERE peer_id = ?1 AND id = ?2 AND (
            (?3 != '' AND fwd_name IS NOT ?3) OR (?4 != 0 AND fwd_date IS NOT ?4)
            OR comments < ?5 OR replies_count < ?6 OR forwards < ?7
            OR (?8 IS NOT NULL AND export_protected IS NOT ?8)
            OR (?9 IS NOT NULL AND topic_id IS NOT ?9))",
    )?;
    let is_live = source != MessageSource::Snapshot;
    let mut accepted = Vec::with_capacity(if is_live { rows.len() } else { 0 });
    let mut rejected = std::collections::HashSet::new();
    let mut buffer = Vec::new();
    for (index, row) in rows.iter().enumerate() {
        let key = (row.peer_id, row.id);
        let entry = page.and_then(|entries| entries.get(&key));
        if entry.is_some_and(|entry| entry.winner != index) {
            continue;
        }
        let preloaded_entry = preloaded.as_mut().and_then(|map| map.remove(&key));
        let marker = match entry {
            Some(entry) => entry.marker,
            None => match preloaded_entry {
                Some((marker, _)) => marker,
                None => deletion_marker(conn, row.peer_id, row.id)?,
            },
        };
        if marker.is_some_and(|m| !m.keep || row.ephemeral) {
            if is_live {
                rejected.insert(key);
            }
            continue;
        }
        let guard = match entry {
            Some(entry) => entry.guard,
            None => match preloaded_entry {
                Some((_, guard)) => guard,
                None => edit_guard(conn, row.peer_id, row.id)?,
            },
        };
        if let Some(ref g) = guard {
            // Late history can enrich a preserved row's forward metadata but
            // cannot overwrite its content. Ordered live edits still apply.
            if (g.deleted && !is_live) || is_stale_edit_for(g, row.edited, row.edit_date, is_live) {
                // Protect ALL content/attachment/keyboard fields from older snapshots (#003),
                // while still allowing non-edit metadata (forward header, counters) to coalesce.
                stale_meta_stmt.execute(params![
                    row.peer_id,
                    row.id,
                    row.fwd_name,
                    row.fwd_date,
                    row.comments,
                    row.replies_count,
                    row.forwards,
                    row.export_protected,
                    row.topic_id,
                ])?;
                if is_live {
                    rejected.insert(key);
                }
                continue;
            }
        }
        // Capture edits only after the stale/tombstone checks. Replaying a
        // rejected version must not archive the current version as a past one.
        if source == MessageSource::Edit
            && guard.is_some()
            && let Some(existing) = get_message_checked(conn, row.peer_id, row.id)?
            && (existing.text != row.text
                || existing.entities != row.entities
                || MediaRevision::from_message(&existing) != MediaRevision::from_message(row)
                || matches!(
                    (&existing.media_identity, &row.media_identity),
                    (Some(prev), Some(next)) if prev != next
                ))
        {
            save_revision(
                conn,
                row.peer_id,
                row.id,
                &existing.text,
                &to_json(&existing.entities),
                existing.date,
                unix_now(),
            )?;
        }
        let entities_json = encode_entities(&row.entities, &mut buffer);
        let next_local_rev: i64 = if is_live && (row.edited || row.edit_date.is_some()) {
            guard.as_ref().map_or(1, |g| g.local_rev + 1)
        } else {
            0
        };
        if !entry.is_some_and(|e| e.translation_source_matches) {
            invalidate_tr.execute(params![row.peer_id, row.id, row.text, entities_json])?;
        }
        stmt.execute(params![
            row.peer_id,
            row.id,
            row.sender_id,
            row.sender_name,
            row.date,
            row.text,
            row.kind,
            row.outgoing,
            row.edited,
            row.image_w,
            row.image_h,
            row.file_name,
            row.file_size,
            row.playable,
            row.grouped_id,
            encode_reactions(&row.reactions),
            row.reply_to_id,
            entities_json,
            row.web
                .as_ref()
                .map(|web| serde_json::to_string(web).unwrap_or_default()),
            row.duration,
            row.ephemeral,
            row.deleted || marker.is_some(),
            marker.map(|m| m.at).or(row.deleted_at),
            row.media_path,
            row.stripped,
            row.fwd_name,
            row.fwd_date,
            row.poll
                .as_ref()
                .map(|poll| serde_json::to_string(poll).unwrap_or_default()),
            row.poll.as_ref().map(|poll| poll.poll_id),
            row.comments,
            row.replies_count,
            row.invert_media,
            row.forwards,
            row.inline_keyboard
                .as_ref()
                .map(|kb| serde_json::to_string(kb).unwrap_or_default()),
            row.rich_content
                .as_ref()
                .map(|rich| serde_json::to_string(rich).unwrap_or_default()),
            row.export_protected,
            row.topic_id,
            row.edit_date,
            next_local_rev,
            row.service
                .as_ref()
                .map(|service| serde_json::to_string(service).unwrap_or_default()),
            row.media_spoiler,
            row.media_identity,
            row.todo
                .as_ref()
                .map(|todo| serde_json::to_string(todo).unwrap_or_default()),
        ])?;
        if marker.is_some() {
            // The row now carries the choice. Consume the wildcard too, so
            // forgetting a peer does not leave a pending copy behind.
            conn.prepare_cached(
                "DELETE FROM message_tombstones WHERE message_id = ?2 AND keep_locally = 1
                 AND (peer_id = ?1 OR (peer_id = 0 AND ?1 > ?3))",
            )?
            .execute(params![row.peer_id, row.id, CHANNEL_ID_CEILING])?;
        }
        // A retained copy may receive an ordered edit, but is never a new
        // message for the dialog preview, notification or unread counter.
        if is_live {
            if marker.is_some() || row.deleted || guard.as_ref().is_some_and(|g| g.deleted) {
                rejected.insert(key);
            } else {
                accepted.push((index, guard.is_some()));
            }
        }
    }
    Ok(SaveMessagesOutcome { accepted, rejected })
}

/// Replaces the cached slice `(.., before_id)` of a chat with a page freshly
/// fetched from Telegram (`rows`, newest first, at most `limit` of them).
///
/// Cached messages inside the span the page covers that the server did not
/// return were deleted remotely. With `save = false` live rows are dropped
/// here; rows already flagged (or holding preserved media) stay as local
/// records. With `save = true` (anti-delete) every removed row is flagged
/// instead, so the user still sees what was removed.
#[cfg(test)]
pub fn sync_history_page(
    conn: &mut Connection,
    save: bool,
    peer_id: i64,
    before_id: Option<i32>,
    limit: usize,
    rows: &[MessageRow],
) -> rusqlite::Result<Vec<MessageRow>> {
    let tx = conn.transaction()?;
    let snapshot = history_snapshot(&tx, peer_id, before_id)?;
    let sync = sync_history_page_in_tx(&tx, save, peer_id, limit, rows, snapshot)?;
    let messages = load_messages_in_range(&tx, peer_id, before_id, limit, sync.lower)?;
    tx.commit()?;
    Ok(messages)
}

/// IDs present before a history request. An out-of-order live delivery can
/// arrive in a gap *below* the previous maximum while the request is in flight.
/// Read only IDs, without decoding message bodies or media.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct HistorySnapshot {
    live_ids: Vec<i32>,
    tracked_ids: Vec<i32>,
    preview_only: Option<HistoryPreview>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct HistoryPreview {
    id: i32,
    retained: bool,
}

pub(crate) fn history_snapshot(
    conn: &Connection,
    peer_id: i64,
    before_id: Option<i32>,
) -> rusqlite::Result<HistorySnapshot> {
    let live_ids = live_ids_before(conn, peer_id, before_id)?;
    let preview_only = if before_id.is_none() {
        preview_without_live_row(conn, peer_id)?
    } else {
        None
    };
    let tracked_ids = tracked_ids_before(conn, peer_id, before_id)?;
    Ok(HistorySnapshot {
        live_ids,
        tracked_ids,
        preview_only,
    })
}

// A delayed dialog page can point to a message missing from the live cache,
// including one already retained locally by a previous deletion.
fn preview_without_live_row(
    conn: &Connection,
    peer_id: i64,
) -> rusqlite::Result<Option<HistoryPreview>> {
    conn.prepare_cached(
        "SELECT d.last_id, m.deleted IS 1 FROM dialogs d
         LEFT JOIN messages m ON m.peer_id = d.peer_id AND m.id = d.last_id
         WHERE d.peer_id = ?1 AND d.last_id > 0 AND (m.id IS NULL OR m.deleted = 1)",
    )?
    .query_row([peer_id], |r| {
        Ok(HistoryPreview {
            id: r.get(0)?,
            retained: r.get(1)?,
        })
    })
    .optional()
}

#[derive(Default)]
pub(crate) struct SyncedHistory {
    pub deleted_ids: Vec<i32>,
    pub unread_changed: Vec<i64>,
    /// Oldest confirmed ID, including locally hidden rows. A short page reaches zero.
    pub lower: i32,
}

/// The edit-detection snapshot of one cached message: only the columns the
/// revision capture compares and archives (`text`, `entities`, `date`), read
/// by primary key through a cached statement. Entities decode exactly like
/// [`map_message_row`] (malformed JSON falls back to empty), so the edit noise
/// filter is identical to the full-row lookup this replaces — without paying
/// for the other 25 columns and their reactions/web/poll JSON parses.
/// `pub(crate)`: the live edit path (`updates::replay_cache_op`) shares it so
/// the noise filter cannot drift between history sync and live edits.
pub(crate) fn revision_snapshot(
    conn: &Connection,
    peer_id: i64,
    id: i32,
) -> rusqlite::Result<Option<(String, Vec<Entity>, i64)>> {
    conn.prepare_cached("SELECT text, entities, date FROM messages WHERE peer_id = ?1 AND id = ?2")?
        .query_row(params![peer_id, id], |row| {
            Ok((row.get(0)?, decode_entities(row_str(row, 1)?), row.get(2)?))
        })
        .optional()
}

/// Reconcile the snapshot and prepare deletion notifications in one transaction.
/// The caller publishes the events only after a successful commit.
pub(crate) fn sync_history_page_in_tx(
    tx: &rusqlite::Transaction<'_>,
    save: bool,
    peer_id: i64,
    limit: usize,
    rows: &[MessageRow],
    snapshot: HistorySnapshot,
) -> rusqlite::Result<SyncedHistory> {
    if limit == 0 {
        return Ok(SyncedHistory::default());
    }
    let mut page = HistoryPage::with_capacity(rows.len());
    let mut ids = Vec::with_capacity(rows.len());
    for (index, row) in rows.iter().enumerate() {
        if row.peer_id == peer_id {
            ids.push(row.id);
        }
        let entry = page.entry((row.peer_id, row.id)).or_insert(HistoryEntry {
            winner: index,
            marker: None,
            guard: None,
            translation_source_matches: false,
        });
        let previous = &rows[entry.winner];
        if (row.edit_date, row.edited) >= (previous.edit_date, previous.edited) {
            entry.winner = index;
        }
    }
    // Coverage uses the original page length, including overlaps. Only a
    // short, single-peer page vouches for the entire remaining history.
    let lower = if rows.len() < limit && rows.len() == ids.len() {
        0
    } else {
        ids.iter().copied().min().unwrap_or(0)
    };
    let saved_at = unix_now();
    tx.prepare_cached(
        "DELETE FROM message_tombstones WHERE (peer_id = ?1 OR peer_id = 0) AND deleted_at < ?2",
    )?
    .execute(params![peer_id, saved_at.saturating_sub(7 * 86_400)])?;
    let requested = (!ids.is_empty()).then(|| to_json(&ids));
    if let Some(encoded) = requested.as_deref() {
        let mut tombstones = tx.prepare_cached(
            "SELECT message_id, MAX(keep_locally), MIN(deleted_at) FROM message_tombstones
             WHERE (peer_id = ?1 OR (peer_id = 0 AND ?1 > ?2))
               AND message_id IN (SELECT value FROM json_each(?3)) GROUP BY message_id",
        )?;
        let mut markers = tombstones.query(params![peer_id, CHANNEL_ID_CEILING, encoded])?;
        while let Some(row) = markers.next()? {
            let id = row.get(0)?;
            if let Some(entry) = page.get_mut(&(peer_id, id)) {
                entry.marker = Some(DeletionMarker {
                    keep: row.get(1)?,
                    at: row.get(2)?,
                });
            }
        }
        // Compare while SQLite owns the text. Only actual changes need a
        // durable copy, and no page-sized buffer of old bodies survives here.
        let mut stmt = tx.prepare_cached(
            "SELECT id, edited, edit_date, local_rev, deleted, text, entities, date FROM messages
             WHERE peer_id = ?1 AND id IN (SELECT value FROM json_each(?2))",
        )?;
        let mut existing = stmt.query(params![peer_id, encoded])?;
        let mut buffer = Vec::new();
        while let Some(old) = existing.next()? {
            let id = old.get(0)?;
            let Some(entry) = page.get_mut(&(peer_id, id)) else {
                continue;
            };
            let guard = EditGuard {
                edited: old.get(1)?,
                edit_date: old.get(2)?,
                local_rev: old.get(3)?,
                deleted: old.get(4)?,
            };
            entry.guard = Some(guard);
            let row = &rows[entry.winner];
            if entry.marker.is_some()
                || guard.deleted
                || is_stale_edit_for(&guard, row.edited, row.edit_date, false)
            {
                continue;
            }
            let text = row_str(old, 5)?;
            let raw = row_str(old, 6)?;
            // Only byte-identical sources may bypass translation invalidation.
            // Older, noncanonical JSON still requires a semantic comparison.
            if text == row.text && raw == encode_entities(&row.entities, &mut buffer) {
                entry.translation_source_matches = true;
                continue;
            }
            let (entities, entities_json) = if raw.is_empty() || raw == "[]" {
                (Vec::new(), "[]")
            } else if let Ok(parsed) = serde_json::from_str::<Vec<Entity>>(raw) {
                (parsed, raw)
            } else {
                (Vec::new(), "[]")
            };
            if text != row.text || entities != row.entities {
                save_revision(tx, peer_id, id, text, entities_json, old.get(7)?, saved_at)?;
            }
        }
    }
    // Mixed pages need the same guards, scoped to the row's own peer.
    if ids.len() != rows.len() {
        for (&(peer, id), entry) in &mut page {
            if peer == peer_id {
                continue;
            }
            let row = &rows[entry.winner];
            entry.marker = deletion_marker(tx, peer, id)?;
            entry.guard = edit_guard(tx, peer, id)?;
            if entry.marker.is_none()
                && let Some(guard) = entry.guard
                && !guard.deleted
                && !is_stale_edit_for(&guard, row.edited, row.edit_date, false)
                && let Some((text, entities, date)) = revision_snapshot(tx, peer, id)?
                && (text != row.text || entities != row.entities)
            {
                save_revision(tx, peer, id, &text, &to_json(&entities), date, saved_at)?;
            }
        }
    }

    // A nonempty response containing only other peers says nothing about this
    // chat's history. Keep the guarded writes without inferring any deletions.
    if !rows.is_empty() && ids.is_empty() {
        save_messages_impl(tx, rows, MessageSource::Snapshot, Some(&page))?;
        return Ok(SyncedHistory::default());
    }

    // Recheck residency before retiring live rows. Otherwise a hard-deleted
    // post with a pin or unread marker would be reported twice.
    let evicted = retire_evicted_ids(tx, peer_id, &snapshot, lower, save, saved_at, |id| {
        page.contains_key(&(peer_id, id))
    })?;
    let mut missing_ids = missing_live_ids(tx, peer_id, &snapshot, lower, |id| {
        page.contains_key(&(peer_id, id))
    })?;
    // Count missing live rows while a preview-only incoming message still
    // occupies its unread slot. The preview itself is handled separately.
    let mut unread_changed = Vec::new();
    if !missing_ids.is_empty() {
        unread_changed = reconcile_deleted_unread(tx, Some(peer_id), &missing_ids)?;
        let encoded = serde_json::to_string(&missing_ids)
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
        if !save {
            tx.execute(
                "INSERT OR IGNORE INTO message_tombstones (peer_id, message_id, deleted_at)
                 SELECT ?1, id, ?3 FROM messages WHERE peer_id = ?1 AND deleted = 0
                   AND media_path IS NULL AND id IN (SELECT value FROM json_each(?2))",
                params![peer_id, encoded, saved_at],
            )?;
            tx.execute(
                "DELETE FROM messages WHERE peer_id = ?1 AND deleted = 0
                   AND media_path IS NULL AND id IN (SELECT value FROM json_each(?2))",
                params![peer_id, encoded],
            )?;
        }
        // All remaining matches, including locally preserved media, leave the live set.
        tx.execute(
            "UPDATE messages SET deleted = 1, deleted_at = COALESCE(deleted_at, ?3)
             WHERE peer_id = ?1 AND deleted = 0 AND id IN (SELECT value FROM json_each(?2))",
            params![peer_id, encoded, saved_at],
        )?;
    }
    // Retire only the same non-live preview seen before the RPC. Its existing
    // copy or tombstone already records the user's choice, even if settings changed.
    if let Some(preview) = snapshot.preview_only
        && preview.id >= lower
        && !page.contains_key(&(peer_id, preview.id))
        && preview_without_live_row(tx, peer_id)? == Some(preview)
    {
        let id = preview.id;
        let changed = tx.execute(
            "UPDATE dialogs SET unread = unread - 1, live_rev = live_rev + 1
             WHERE peer_id = ?1 AND unread > 0 AND last_outgoing = 0 AND last_id > read_inbox_max_id",
            [peer_id],
        )?;
        if changed != 0 && unread_changed.is_empty() {
            unread_changed.push(peer_id);
        }
        if !preview.retained && deletion_marker(tx, peer_id, id)?.is_none() {
            if save {
                mark_deleted_rows(tx, Some(peer_id), &[id])?;
            } else {
                remove_deleted_rows(tx, Some(peer_id), &[id])?;
            }
        }
        if !evicted.contains(&id) {
            missing_ids.push(id);
        }
    }
    if !missing_ids.is_empty() {
        let encoded = to_json(&missing_ids);
        tx.prepare_cached(
            "DELETE FROM local_message_pins WHERE peer_id = ?1
             AND message_id IN (SELECT value FROM json_each(?2))",
        )?
        .execute(params![peer_id, encoded])?;
        if !save {
            // A concurrent gap fill may have been trimmed too. Only discard
            // translations for confirmed deletions without a retained copy.
            tx.prepare_cached(
                "DELETE FROM translations_cache WHERE peer_id = ?1
                   AND message_id IN (SELECT value FROM json_each(?2))
                   AND NOT EXISTS (SELECT 1 FROM messages WHERE peer_id = ?1
                                   AND id = translations_cache.message_id)",
            )?
            .execute(params![peer_id, encoded])?;
            clear_hard_deleted_revisions(tx, Some(peer_id), &encoded)?;
        }
    }
    missing_ids.extend(evicted);
    let _ = save_messages_impl(tx, rows, MessageSource::Snapshot, Some(&page))?;
    // A replacement preview may have arrived for the first time on this page.
    refresh_deleted_previews(tx, Some(peer_id), &missing_ids)?;

    // Make room OUTSIDE the requested IDs. This keeps the cache bounded while
    // guaranteeing that the just-fetched oldest/middle page survives its own
    // trim and can be read back atomically by the caller.
    trim_live_messages_except(tx, peer_id, LIVE_MESSAGE_CAP, requested.as_deref())?;
    Ok(SyncedHistory {
        deleted_ids: missing_ids,
        unread_changed,
        lower,
    })
}

/// How many LIVE messages one chat keeps in the cache. Older ones are
/// refetched from Telegram when the user scrolls back; anti-delete rows
/// (deleted = 1) are exempt — they can never be fetched again.
const LIVE_MESSAGE_CAP: usize = 5000;

/// The requested page already has an encoded list of IDs. Reuse it for both
/// statements, keeping the SQL cacheable regardless of the size of a page.
fn trim_live_messages_except(
    conn: &Connection,
    peer_id: i64,
    cap: usize,
    requested: Option<&str>,
) -> rusqlite::Result<()> {
    // A cap beyond SQLite's integer range cannot be exceeded.
    let Ok(cap) = i64::try_from(cap) else {
        return Ok(());
    };
    let exempt: i64 = match requested {
        Some(ids) => conn
            .prepare_cached(
                "SELECT count(*) FROM messages WHERE peer_id = ?1 AND deleted = 0
                 AND id IN (SELECT value FROM json_each(?2))",
            )?
            .query_row(params![peer_id, ids], |row| row.get(0))?,
        None => 0,
    };
    let keep = (cap - exempt).max(0);
    if keep == 0 {
        conn.prepare_cached(
            "DELETE FROM messages WHERE peer_id = ?1 AND deleted = 0 AND media_path IS NULL
             AND (?2 IS NULL OR id NOT IN (SELECT value FROM json_each(?2)))",
        )?
        .execute(params![peer_id, requested])?;
        return Ok(());
    }
    // Find the first replaceable row beyond the kept budget directly via the
    // covering live-message index, avoiding a full COUNT(*) + OFFSET scan.
    let cutoff_id: Option<i32> = conn
        .prepare_cached(
            "SELECT id FROM messages INDEXED BY messages_live_by_peer
             WHERE peer_id = ?1 AND deleted = 0 AND media_path IS NULL
               AND (?2 IS NULL OR id NOT IN (SELECT value FROM json_each(?2)))
             ORDER BY id DESC LIMIT 1 OFFSET ?3",
        )?
        .query_row(params![peer_id, requested, keep], |row| row.get(0))
        .optional()?;
    let Some(cutoff_id) = cutoff_id else {
        return Ok(());
    };
    // Never select retained media or anti-delete rows, even if older than cutoff_id.
    conn.prepare_cached(
        "DELETE FROM messages WHERE peer_id = ?1 AND deleted = 0 AND media_path IS NULL
         AND id <= ?2
         AND (?3 IS NULL OR id NOT IN (SELECT value FROM json_each(?3)))",
    )?
    .execute(params![peer_id, cutoff_id, requested])?;
    Ok(())
}

/// Drops the oldest replaceable live rows above the per-chat budget.
pub fn trim_live_messages(conn: &Connection, peer_id: i64, cap: usize) -> rusqlite::Result<()> {
    trim_live_messages_except(conn, peer_id, cap, None)
}

/// Smallest dialog ID that is not a channel or supergroup. Messages in those
/// have per-chat IDs; everywhere else IDs are unique across the account.
/// THE single source of truth for the two ID spaces — the TS mirror is
/// `hasOwnMessageIds` in src/lib/ipc.ts; keep them in sync.
pub const CHANNEL_ID_CEILING: i64 = -1_000_000_000_000;

/// Current unix time in seconds, for stamping deletions.
fn unix_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs() as i64)
}

/// Flags messages Telegram reported as deleted, keeping the rows so the
/// user can still see what was removed. `deleted_at` is only stamped the
/// first time: re-marking an already-flagged row must not lose the original
/// deletion time.
///
/// Same channel/elsewhere split as `delete_messages`: deletions outside
/// channels arrive without a chat, only with account-wide message IDs.
#[cfg(test)]
pub fn mark_messages_deleted(
    conn: &mut Connection,
    channel_peer_id: Option<i64>,
    ids: &[i32],
) -> rusqlite::Result<()> {
    let tx = conn.transaction()?;
    mark_messages_deleted_inner(&tx, channel_peer_id, ids)?;
    tx.commit()
}

/// Decrements `dialogs.unread` for any live incoming messages in `ids` that are currently
/// unread (above `read_inbox_max_id`, or within the newest `unread` incoming rows when
/// `read_inbox_max_id == 0`) BEFORE those rows are deleted or marked deleted (#080).
fn reconcile_deleted_unread(
    conn: &Connection,
    channel_peer_id: Option<i64>,
    ids: &[i32],
) -> rusqlite::Result<Vec<i64>> {
    let mut counts: std::collections::HashMap<i64, i32> = std::collections::HashMap::new();
    let mut q_channel = conn.prepare_cached(
        "SELECT m.peer_id, m.id, d.unread, d.read_inbox_max_id FROM messages m
         JOIN dialogs d ON d.peer_id = m.peer_id
         WHERE m.peer_id = ?1 AND m.id = ?2 AND m.deleted = 0 AND m.outgoing = 0 AND d.unread > 0",
    )?;
    let mut q_elsewhere = conn.prepare_cached(
        "SELECT m.peer_id, m.id, d.unread, d.read_inbox_max_id FROM messages m
         JOIN dialogs d ON d.peer_id = m.peer_id
         WHERE m.id = ?1 AND m.peer_id > ?2 AND m.deleted = 0 AND m.outgoing = 0 AND d.unread > 0",
    )?;
    // Find the oldest unread incoming ID once per peer, before the batch
    // mutates any rows. Counting newer rows for every ID was quadratic.
    let mut unread_floors = std::collections::HashMap::new();
    // Dialogs may arrive before message bodies. Include the current incoming
    // preview once, even when a page returning that message is still pending.
    let mut q_unread_floor = conn.prepare_cached(
        "SELECT id FROM messages
         WHERE peer_id = ?1 AND deleted = 0 AND outgoing = 0
         UNION ALL
         SELECT d.last_id FROM dialogs d
         WHERE d.peer_id = ?1 AND d.last_id > 0 AND d.last_outgoing = 0
           AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.peer_id = d.peer_id
                           AND m.id = d.last_id AND m.deleted = 0)
         ORDER BY id DESC LIMIT 1 OFFSET ?2",
    )?;
    let mut check_candidate =
        |peer_id: i64, msg_id: i32, unread: i32, read_max: i32| -> rusqlite::Result<()> {
            let is_unread = if read_max > 0 {
                msg_id > read_max
            } else {
                let floor = match unread_floors.entry(peer_id) {
                    std::collections::hash_map::Entry::Occupied(entry) => *entry.get(),
                    std::collections::hash_map::Entry::Vacant(entry) => {
                        let floor: Option<i32> = q_unread_floor
                            .query_row(params![peer_id, unread - 1], |row| row.get(0))
                            .optional()?;
                        *entry.insert(floor.unwrap_or(i32::MIN))
                    }
                };
                msg_id >= floor
            };
            if is_unread {
                *counts.entry(peer_id).or_insert(0) += 1;
            }
            Ok(())
        };
    let mut seen_ids = std::collections::HashSet::with_capacity(ids.len());
    for &id in ids {
        if !seen_ids.insert(id) {
            continue;
        }
        match channel_peer_id {
            Some(peer_id) => {
                if let Some((p, mid, unread, read_max)) = q_channel
                    .query_row(params![peer_id, id], |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, i32>(1)?,
                            r.get::<_, i32>(2)?,
                            r.get::<_, i32>(3)?,
                        ))
                    })
                    .optional()?
                {
                    check_candidate(p, mid, unread, read_max)?;
                }
            }
            None => {
                let rows = q_elsewhere.query_map(params![id, CHANNEL_ID_CEILING], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, i32>(1)?,
                        r.get::<_, i32>(2)?,
                        r.get::<_, i32>(3)?,
                    ))
                })?;
                for row in rows {
                    let (p, mid, unread, read_max) = row?;
                    check_candidate(p, mid, unread, read_max)?;
                }
            }
        }
    }
    // A dialog page can arrive before the last message's body. In that case
    // the preview owns an unread slot, but neither message query above finds
    // it. Check the batch once per dialog while the old preview is still live.
    let (scope, op) = match channel_peer_id {
        Some(peer_id) => (peer_id, "="),
        None => (CHANNEL_ID_CEILING, ">"),
    };
    let mut previews = conn.prepare_cached(&format!(
        "SELECT d.peer_id, d.last_id, d.unread, d.read_inbox_max_id FROM dialogs d
         WHERE d.peer_id {op} ?1 AND d.last_id > 0 AND d.last_outgoing = 0 AND d.unread > 0
           AND d.last_id IN (SELECT value FROM json_each(?2))
           AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.peer_id = d.peer_id
                           AND m.id = d.last_id AND m.deleted = 0)"
    ))?;
    let mut rows = previews.query(params![scope, to_json(ids)])?;
    while let Some(row) = rows.next()? {
        check_candidate(row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)?;
    }
    if !counts.is_empty() {
        let mut dec = conn.prepare_cached(
            "UPDATE dialogs SET unread = MAX(0, unread - ?2), live_rev = live_rev + 1 WHERE peer_id = ?1",
        )?;
        for (peer_id, delta) in &counts {
            dec.execute(params![peer_id, delta])?;
        }
    }
    Ok(counts.into_keys().collect())
}

/// The marking without its own transaction (batch replay; see
/// `save_messages_inner` for why order matters).
#[cfg(test)]
pub fn mark_messages_deleted_inner(
    conn: &Connection,
    channel_peer_id: Option<i64>,
    ids: &[i32],
) -> rusqlite::Result<()> {
    apply_deletion_inner(conn, true, channel_peer_id, ids).map(|_| ())
}

/// Run both kinds of deletion in the caller's transaction. Return only the
/// peers whose unread counts changed so replay can publish their final badges.
pub(crate) fn apply_deletion_inner(
    conn: &Connection,
    save: bool,
    channel_peer_id: Option<i64>,
    ids: &[i32],
) -> rusqlite::Result<Vec<i64>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let changed = reconcile_deleted_unread(conn, channel_peer_id, ids)?;
    if save {
        mark_deleted_rows(conn, channel_peer_id, ids)?;
    } else {
        remove_deleted_rows(conn, channel_peer_id, ids)?;
    }
    // Intermediate successors may also be deleted. Refresh after the whole batch.
    refresh_deleted_previews(conn, channel_peer_id, ids)?;
    Ok(changed)
}

fn mark_deleted_rows(
    conn: &Connection,
    channel_peer_id: Option<i64>,
    ids: &[i32],
) -> rusqlite::Result<()> {
    let now = unix_now();
    let encoded = serde_json::to_string(ids)
        .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
    match channel_peer_id {
        Some(peer_id) => {
            conn.prepare_cached(
                "UPDATE messages SET deleted = 1, deleted_at = ?3
                 WHERE peer_id = ?1 AND deleted = 0 AND id IN (SELECT value FROM json_each(?2))",
            )?
            .execute(params![peer_id, encoded, now])?;
            // The row may be absent when Telegram confirms deletion before history.
            conn.prepare_cached(
                "INSERT OR IGNORE INTO message_tombstones (peer_id, message_id, deleted_at, keep_locally)
                 SELECT ?1, ids.value, ?3, 1
                 FROM (SELECT DISTINCT value FROM json_each(?2)) AS ids
                 WHERE NOT EXISTS (
                     SELECT 1 FROM messages WHERE peer_id = ?1 AND id = ids.value
                 ) AND NOT EXISTS (
                     SELECT 1 FROM message_tombstones
                     WHERE message_id = ids.value AND (peer_id = ?1 OR (peer_id = 0 AND ?1 > ?4))
                 )",
            )?
            .execute(params![peer_id, encoded, now, CHANNEL_ID_CEILING])?;
        }
        None => {
            conn.prepare_cached(
                "UPDATE messages SET deleted = 1, deleted_at = ?3
                 WHERE peer_id > ?2 AND deleted = 0 AND id IN (SELECT value FROM json_each(?1))",
            )?
            .execute(params![encoded, CHANNEL_ID_CEILING, now])?;
            conn.prepare_cached(
                "INSERT OR IGNORE INTO message_tombstones (peer_id, message_id, deleted_at, keep_locally)
                 SELECT 0, ids.value, ?2, 1
                 FROM (SELECT DISTINCT value FROM json_each(?1)) AS ids
                 WHERE NOT EXISTS (
                     SELECT 1 FROM messages WHERE id = ids.value AND peer_id > ?3
                 ) AND NOT EXISTS (
                     SELECT 1 FROM message_tombstones WHERE message_id = ids.value AND peer_id > ?3
                 )",
            )?
            .execute(params![encoded, now, CHANNEL_ID_CEILING])?;
        }
    }
    clear_deleted_side_rows_encoded(conn, channel_peer_id, &encoded, true)
}

/// Removes messages Telegram reported as deleted. Deletions outside channels
/// arrive without a chat, only with account-wide message IDs. With
/// `save = true` (anti-delete) the rows are flagged instead of dropped.
#[cfg(test)]
pub fn delete_messages(
    conn: &mut Connection,
    save: bool,
    channel_peer_id: Option<i64>,
    ids: &[i32],
) -> rusqlite::Result<()> {
    if save {
        return mark_messages_deleted(conn, channel_peer_id, ids);
    }
    let tx = conn.transaction()?;
    delete_messages_inner(&tx, channel_peer_id, ids)?;
    tx.commit()
}

/// The removal without its own transaction (batch replay).
#[cfg(test)]
pub fn delete_messages_inner(
    conn: &Connection,
    channel_peer_id: Option<i64>,
    ids: &[i32],
) -> rusqlite::Result<()> {
    apply_deletion_inner(conn, false, channel_peer_id, ids).map(|_| ())
}

fn remove_deleted_rows(
    conn: &Connection,
    channel_peer_id: Option<i64>,
    ids: &[i32],
) -> rusqlite::Result<()> {
    let now = unix_now();
    let encoded = serde_json::to_string(ids)
        .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
    match channel_peer_id {
        Some(peer_id) => {
            conn.prepare_cached(
                "INSERT OR IGNORE INTO message_tombstones (peer_id, message_id, deleted_at)
                 SELECT ?1, ids.value, ?3
                 FROM (SELECT DISTINCT value FROM json_each(?2)) AS ids
                 WHERE NOT EXISTS (
                     SELECT 1 FROM messages
                     WHERE peer_id = ?1 AND id = ids.value AND (media_path IS NOT NULL OR deleted = 1)
                 ) AND NOT EXISTS (
                     SELECT 1 FROM message_tombstones
                     WHERE message_id = ids.value AND peer_id = 0 AND ?1 > ?4 AND keep_locally = 1
                 )",
            )?
            .execute(params![peer_id, encoded, now, CHANNEL_ID_CEILING])?;
            conn.prepare_cached(
                "DELETE FROM messages
                 WHERE peer_id = ?1 AND media_path IS NULL AND deleted = 0
                   AND id IN (SELECT value FROM json_each(?2))",
            )?
            .execute(params![peer_id, encoded])?;
            conn.prepare_cached(
                "UPDATE messages SET deleted = 1, deleted_at = COALESCE(deleted_at, ?3)
                 WHERE peer_id = ?1 AND media_path IS NOT NULL
                   AND id IN (SELECT value FROM json_each(?2))",
            )?
            .execute(params![peer_id, encoded, now])?;
        }
        None => {
            conn.prepare_cached(
                "INSERT OR IGNORE INTO message_tombstones (peer_id, message_id, deleted_at)
                 SELECT peer_id, id, ?3 FROM messages
                 WHERE id IN (SELECT value FROM json_each(?1))
                   AND peer_id > ?2 AND media_path IS NULL AND deleted = 0",
            )?
            .execute(params![encoded, CHANNEL_ID_CEILING, now])?;
            conn.prepare_cached(
                "INSERT OR IGNORE INTO message_tombstones (peer_id, message_id, deleted_at)
                 SELECT 0, ids.value, ?3
                 FROM (SELECT DISTINCT value FROM json_each(?1)) AS ids
                 WHERE NOT EXISTS (
                     SELECT 1 FROM messages
                     WHERE id = ids.value AND peer_id > ?2 AND (media_path IS NOT NULL OR deleted = 1)
                 ) AND NOT EXISTS (
                     SELECT 1 FROM message_tombstones
                     WHERE message_id = ids.value AND peer_id > ?2 AND keep_locally = 1
                 )",
            )?
            .execute(params![encoded, CHANNEL_ID_CEILING, now])?;
            conn.prepare_cached(
                "DELETE FROM messages
                 WHERE peer_id > ?2 AND media_path IS NULL AND deleted = 0
                   AND id IN (SELECT value FROM json_each(?1))",
            )?
            .execute(params![encoded, CHANNEL_ID_CEILING])?;
            conn.prepare_cached(
                "UPDATE messages SET deleted = 1, deleted_at = COALESCE(deleted_at, ?3)
                 WHERE peer_id > ?2 AND media_path IS NOT NULL
                   AND id IN (SELECT value FROM json_each(?1))",
            )?
            .execute(params![encoded, CHANNEL_ID_CEILING, now])?;
        }
    }
    clear_deleted_side_rows_encoded(conn, channel_peer_id, &encoded, false)
}

fn clear_deleted_side_rows(
    conn: &Connection,
    channel_peer_id: Option<i64>,
    ids: &[i32],
    keep_translations: bool,
) -> rusqlite::Result<()> {
    let encoded = serde_json::to_string(ids)
        .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
    clear_deleted_side_rows_encoded(conn, channel_peer_id, &encoded, keep_translations)
}

fn clear_deleted_side_rows_encoded(
    conn: &Connection,
    channel_peer_id: Option<i64>,
    encoded: &str,
    keep_translations: bool,
) -> rusqlite::Result<()> {
    // Account-wide deletes would otherwise scan the peer-first translation
    // index for each ID. Bind one ID set for both tables, including uncached IDs.
    let (scope, unpin, untranslate) = match channel_peer_id {
        Some(peer_id) => (
            peer_id,
            "DELETE FROM local_message_pins WHERE peer_id = ?1 AND message_id IN (SELECT value FROM json_each(?2))",
            "DELETE FROM translations_cache WHERE peer_id = ?1 AND message_id IN (SELECT value FROM json_each(?2))",
        ),
        None => (
            CHANNEL_ID_CEILING,
            "DELETE FROM local_message_pins WHERE peer_id > ?1 AND message_id IN (SELECT value FROM json_each(?2))",
            "DELETE FROM translations_cache WHERE peer_id > ?1 AND message_id IN (SELECT value FROM json_each(?2))",
        ),
    };
    conn.prepare_cached(unpin)?
        .execute(params![scope, encoded])?;
    if !keep_translations {
        conn.prepare_cached(untranslate)?
            .execute(params![scope, encoded])?;
        clear_hard_deleted_revisions(conn, channel_peer_id, encoded)?;
    }
    Ok(())
}

// Edit history contains complete earlier bodies. Remove it only after a
// confirmed hard deletion, never on eviction or for a retained copy/choice.
fn clear_hard_deleted_revisions(
    conn: &Connection,
    channel_peer_id: Option<i64>,
    encoded: &str,
) -> rusqlite::Result<()> {
    let (scope, op) = match channel_peer_id {
        Some(peer_id) => (peer_id, "="),
        None => (CHANNEL_ID_CEILING, ">"),
    };
    conn.prepare_cached(&format!(
        "DELETE FROM edited_message WHERE peer_id {op} ?1
           AND message_id IN (SELECT value FROM json_each(?2))
           AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.peer_id = edited_message.peer_id
                           AND m.id = edited_message.message_id)
           AND (SELECT MAX(t.keep_locally) FROM message_tombstones t
                WHERE t.message_id = edited_message.message_id
                  AND (t.peer_id = edited_message.peer_id
                       OR (t.peer_id = 0 AND edited_message.peer_id > ?3))) = 0"
    ))?
    .execute(params![scope, encoded, CHANNEL_ID_CEILING])?;
    Ok(())
}

fn fallback_deleted_preview_text(text: String, kind: &str, file_name: String) -> String {
    if !text.trim().is_empty() {
        return text;
    }
    match kind {
        "photo" => "Фото".to_owned(),
        "video" => "Видео".to_owned(),
        "round" => "Видеосообщение".to_owned(),
        "voice" => "Голосовое сообщение".to_owned(),
        "audio" => {
            if file_name.trim().is_empty() {
                "Аудио".to_owned()
            } else {
                file_name
            }
        }
        "sticker" => "Стикер".to_owned(),
        "gif" => "GIF".to_owned(),
        "poll" => "Опрос".to_owned(),
        "contact" => "Контакт".to_owned(),
        "location" => "Геопозиция".to_owned(),
        "dice" => "Кубик".to_owned(),
        "document" => {
            if file_name.trim().is_empty() {
                "Файл".to_owned()
            } else {
                file_name
            }
        }
        "media" => "Медиа".to_owned(),
        _ => String::new(),
    }
}

/// v53: pre-spoiler clients persisted unmasked materialized previews. Repair
/// only the matching preview; retain unmatched excerpts in place but mark
/// them unverified so IPC never displays them before a fresh write.
pub(crate) fn migrate_legacy_spoiler_previews(
    conn: &Connection, repair_dialogs: bool, repair_channels: bool,
) -> rusqlite::Result<()> {
    for (repair, table, sql) in [
        (repair_dialogs, "dialogs",
         "SELECT d.peer_id, d.last_text, m.text, m.entities, m.kind, m.file_name
          FROM dialogs d
          LEFT JOIN messages m ON m.peer_id = d.peer_id AND m.id = d.last_id
             AND m.date = d.last_date AND m.deleted = 0
          WHERE d.last_text != ''"),
        (repair_channels, "local_channels",
         "SELECT lc.peer_id, lc.last_text, m.text, m.entities, m.kind, m.file_name
          FROM local_channels lc
          LEFT JOIN messages m ON m.peer_id = lc.peer_id AND m.deleted = 0
             AND m.date = lc.last_date
             AND m.id = (SELECT id FROM messages WHERE peer_id = lc.peer_id
                           AND deleted = 0 ORDER BY id DESC LIMIT 1)
          WHERE lc.last_text != ''"),
    ] {
        if !repair { continue; }
        let repairs: Vec<(i64, Option<String>)> = {
            let mut select = conn.prepare(sql)?;
            let mapped = select.query_map([], |row| {
                let peer: i64 = row.get(0)?;
                // Recovery may have salvaged ill-typed text values. Keep
                // those rows unverified rather than failing the DB recovery.
                let Ok(old) = row.get::<_, String>(1) else { return Ok((peer, None)); };
                let raw = row.get::<_, Option<String>>(2).ok().flatten();
                let json = row.get::<_, Option<String>>(3).ok().flatten();
                let kind = row.get::<_, Option<String>>(4).ok().flatten();
                let file = row.get::<_, Option<String>>(5).ok().flatten();
                let verified = raw.zip(json).zip(kind).and_then(|((raw, json), kind)| {
                    // Unknown/damaged metadata is not an explicit empty entity list.
                    let entities: Vec<Entity> = serde_json::from_str(&json).ok()?;
                    let masked = mask_spoiler_text(&raw, &entities);
                    if !masked.trim().is_empty() {
                        let compact = |text: &str| text.chars()
                            .map(|c| if c.is_control() { ' ' } else { c })
                            .take(120).collect::<String>();
                        if old == compact(&raw) {
                            return Some(compact(&masked));
                        }
                        // A channel's last_msg_id is a watermark, not always the
                        // source of its excerpt. Require the candidate to match.
                        if table == "local_channels" && old != raw && old != masked && old != compact(&masked) {
                            return None;
                        }
                        return Some(masked);
                    }
                    if kind == "todo" {
                        return Some("Список дел".to_owned());
                    }
                    let safe = if table == "local_channels" {
                        kind
                    } else {
                        fallback_deleted_preview_text(masked, &kind, file.unwrap_or_default())
                    };
                    if table == "local_channels" && safe != old {
                        return None;
                    }
                    Some(if safe.is_empty() { "Сообщение".to_owned() } else { safe })
                });
                Ok((peer, verified))
            })?;
            mapped.collect::<rusqlite::Result<Vec<_>>>()?
        };
        let mut verified = conn.prepare(&format!(
            "UPDATE {table} SET last_text = ?2, preview_unverified = 0 WHERE peer_id = ?1"
        ))?;
        let mut unknown = conn.prepare(&format!(
            "UPDATE {table} SET preview_unverified = 1 WHERE peer_id = ?1"
        ))?;
        for (peer, repair) in repairs {
            if let Some(text) = repair {
                verified.execute(params![peer, text])?;
            } else {
                unknown.execute([peer])?;
            }
        }
    }
    Ok(())
}

/// If a deletion removed the current preview, select the newest remaining
/// live cached row. Preserved anti-delete/burn rows are not live successors.
/// An empty result is represented by last_id = 0 and an empty preview, the
/// refetch marker used until the next server dialog sync supplies the truth.
pub(crate) fn refresh_deleted_previews(
    conn: &Connection,
    channel_peer_id: Option<i64>,
    ids: &[i32],
) -> rusqlite::Result<()> {
    if ids.is_empty() {
        return Ok(());
    }
    let mut targets = Vec::new();
    match channel_peer_id {
        Some(peer_id) => {
            if peer_id <= CHANNEL_ID_CEILING
                && conn
                    .prepare_cached("SELECT 1 FROM local_channels WHERE peer_id = ?1")?
                    .exists([peer_id])?
            {
                refresh_local_channel_after_deletions(conn, peer_id, ids)?;
            }
            let last_id = conn
                .prepare_cached("SELECT last_id FROM dialogs WHERE peer_id = ?1")?
                .query_row([peer_id], |row| row.get::<_, i32>(0))
                .optional()?;
            if last_id.is_some_and(|last_id| ids.contains(&last_id)) {
                targets.push(peer_id);
            }
        }
        None => {
            // last_id has no index. Materialize the ID set once and scan the
            // non-channel dialogs once, even for batches above SQLite's bind limit.
            let encoded = serde_json::to_string(ids)
                .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
            let mut stmt = conn.prepare_cached(
                "SELECT peer_id FROM dialogs WHERE peer_id > ?1
                 AND last_id IN (SELECT value FROM json_each(?2))",
            )?;
            let rows = stmt.query_map(params![CHANNEL_ID_CEILING, encoded], |row| {
                row.get::<_, i64>(0)
            })?;
            for row in rows {
                targets.push(row?);
            }
        }
    }
    if targets.is_empty() {
        return Ok(());
    }
    let mut latest = conn.prepare_cached(
        "SELECT id, text, kind, file_name, date, outgoing, sender_id, reply_to_id, entities FROM messages
         WHERE peer_id = ?1 AND deleted = 0 ORDER BY id DESC LIMIT 1",
    )?;
    let mut update = conn.prepare_cached(
        "UPDATE dialogs SET last_text = ?2, preview_unverified = 0, last_date = ?3, last_outgoing = ?4, last_id = ?5,
                            last_sender_id = ?6, last_reply_to_id = ?7, live_rev = live_rev + 1
         WHERE peer_id = ?1",
    )?;
    for peer_id in targets {
        let (id, text, date, outgoing, sender, reply) = latest
            .query_row([peer_id], |row| {
                let kind: String = row.get(2)?;
                let raw_text: String = row.get(1)?;
                let masked = mask_cached_preview(&raw_text, row_str(row, 8)?);
                Ok((
                    row.get::<_, i32>(0)?,
                    fallback_deleted_preview_text(masked, &kind, row.get(3)?),
                    row.get::<_, i64>(4)?,
                    row.get::<_, bool>(5)?,
                    row.get::<_, Option<i64>>(6)?,
                    row.get::<_, Option<i32>>(7)?,
                ))
            })
            .optional()?
            .unwrap_or_default();
        update.execute(params![peer_id, text, date, outgoing, id, sender, reply])?;
    }
    Ok(())
}

/// Whether `peer_id` is excepted from ghost mode: a listed chat still gets
/// read receipts while the global switch hides them everywhere else.
pub fn ghost_exception(conn: &Connection, peer_id: i64) -> rusqlite::Result<bool> {
    conn.prepare_cached("SELECT 1 FROM ghost_exceptions WHERE peer_id = ?1")?
        .query_row([peer_id], |_| Ok(()))
        .optional()
        .map(|found| found.is_some())
}

/// Adds or removes the ghost-mode exception for `peer_id`.
pub fn set_ghost_exception(conn: &mut Connection, peer_id: i64, on: bool) -> rusqlite::Result<()> {
    if on {
        conn.prepare_cached("INSERT OR IGNORE INTO ghost_exceptions VALUES (?1)")?
            .execute([peer_id])?;
    } else {
        conn.prepare_cached("DELETE FROM ghost_exceptions WHERE peer_id = ?1")?
            .execute([peer_id])?;
    }
    Ok(())
}

/// Whether `peer_id` is excepted from ghost typing: a listed chat still sees
/// the typing notice while the global switch hides it everywhere else.
pub fn ghost_typing_exception(conn: &Connection, peer_id: i64) -> rusqlite::Result<bool> {
    conn.prepare_cached("SELECT 1 FROM ghost_typing_exceptions WHERE peer_id = ?1")?
        .query_row([peer_id], |_| Ok(()))
        .optional()
        .map(|found| found.is_some())
}

/// Adds or removes the ghost-typing exception for `peer_id`.
pub fn set_ghost_typing_exception(
    conn: &mut Connection,
    peer_id: i64,
    on: bool,
) -> rusqlite::Result<()> {
    if on {
        conn.prepare_cached("INSERT OR IGNORE INTO ghost_typing_exceptions VALUES (?1)")?
            .execute([peer_id])?;
    } else {
        conn.prepare_cached("DELETE FROM ghost_typing_exceptions WHERE peer_id = ?1")?
            .execute([peer_id])?;
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct FeedPost {
    pub peer_id: i64,
    pub peer_title: String,
    pub peer_photo_id: Option<String>,
    pub is_local: bool,
    pub message: MessageRow,
}

/// Aggregated reverse-chronological feed across active (or archived when
/// `include_archived` is true) channels and local channels, paged with a
/// lossless `(date, id, peer_id)` keyset cursor.
pub fn load_channel_feed(
    conn: &Connection,
    limit: usize,
    before_date: Option<i64>,
    before_id: Option<i32>,
    before_peer_id: Option<i64>,
    peer_id: Option<i64>,
    include_archived: bool,
) -> rusqlite::Result<Vec<FeedPost>> {
    let clamped = if limit == 0 { 40 } else { limit.min(100) };
    let archived_flag: i64 = if include_archived { 1 } else { 0 };

    struct EligibleChannel {
        peer_id: i64,
        title: Option<String>,
        photo_id: Option<String>,
        is_local: bool,
    }

    // Resolve eligible channel peers first so we never scan non-channel rows
    // in `messages`.
    let channels: Vec<EligibleChannel> = conn
        .prepare_cached(
            "SELECT d.peer_id, d.title, d.photo_id, 0 AS is_local
             FROM dialogs d
             WHERE d.kind = 'channel' AND (?1 = 1 OR d.archived = 0)
               AND (?2 IS NULL OR d.peer_id = ?2)
             UNION ALL
             SELECT lc.peer_id, lc.title, CAST(lc.photo_id AS TEXT), 1 AS is_local
             FROM local_channels lc
             WHERE (?2 IS NULL OR lc.peer_id = ?2)
               AND NOT EXISTS (
                   SELECT 1 FROM dialogs d2
                   WHERE d2.peer_id = lc.peer_id AND d2.kind = 'channel'
               )",
        )?
        .query_map(params![archived_flag, peer_id], |row| {
            Ok(EligibleChannel {
                peer_id: row.get(0)?,
                title: row.get(1)?,
                photo_id: row.get(2)?,
                is_local: row.get::<_, i64>(3)? != 0,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;

    if channels.is_empty() {
        return Ok(Vec::new());
    }

    // Phase 1: keyset-seek each eligible channel via the covering index
    // `messages_live_by_peer_date (peer_id, date DESC, id DESC) WHERE deleted = 0`.
    // A NULL cursor component excludes rows tied on all preceding components.
    let mut key_stmt = conn.prepare_cached(
        "SELECT date, id FROM messages INDEXED BY messages_live_by_peer_date
         WHERE peer_id = ?1 AND deleted = 0
           AND date <= COALESCE(?2, 9223372036854775807)
           AND (?2 IS NULL OR (date, id, peer_id) < (?2, ?3, ?4))
         ORDER BY date DESC, id DESC
         LIMIT ?5",
    )?;
    let mut candidates: Vec<(i64, i32, usize)> = Vec::new();
    for (idx, ch) in channels.iter().enumerate() {
        let mut rows = key_stmt.query_map(
            params![
                ch.peer_id,
                before_date,
                before_id,
                before_peer_id,
                clamped as i64
            ],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i32>(1)?)),
        )?;
        for entry in rows.by_ref() {
            let (date, id) = entry?;
            candidates.push((date, id, idx));
        }
    }

    if candidates.is_empty() {
        return Ok(Vec::new());
    }

    // Phase 2: merge across channels by exact `(date DESC, id DESC, peer_id DESC)`
    // order and keep only the requested page.
    candidates.sort_unstable_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| channels[b.2].peer_id.cmp(&channels[a.2].peer_id))
    });
    candidates.truncate(clamped);

    // Phase 3: hydrate only the winning rows by primary key `(peer_id, id)`.
    let mut row_stmt = conn.prepare_cached(concat!(
        "SELECT ",
        message_columns!(),
        " FROM messages m WHERE m.peer_id = ?1 AND m.id = ?2"
    ))?;
    let mut out = Vec::with_capacity(candidates.len());
    for (_, id, idx) in candidates {
        let ch = &channels[idx];
        if let Some(message) = row_stmt
            .query_row(params![ch.peer_id, id], map_message_row)
            .optional()?
        {
            let peer_title = ch
                .title
                .clone()
                .unwrap_or_else(|| message.sender_name.clone());
            out.push(FeedPost {
                peer_id: ch.peer_id,
                peer_title,
                peer_photo_id: ch.photo_id.clone(),
                is_local: ch.is_local,
                message,
            });
        }
    }
    Ok(out)
}

/// Loads distinct positive user authors for `peer_id` from local SQLite history,
/// ordered by most recent post date, used for fast hidden-members discovery.
pub fn load_cached_authors(
    conn: &Connection,
    peer_id: i64,
    limit: usize,
) -> rusqlite::Result<Vec<(i64, String)>> {
    let clamped = limit.clamp(1, 500) as i64;
    let mut stmt = conn.prepare_cached(
        "SELECT sender_id, sender_name
         FROM (
             SELECT sender_id, sender_name, MAX(date) AS last_date
             FROM messages
             WHERE peer_id = ?1 AND sender_id IS NOT NULL AND sender_id > 0 AND deleted = 0
             GROUP BY sender_id
         )
         ORDER BY last_date DESC
         LIMIT ?2",
    )?;
    stmt.query_map(params![peer_id, clamped], |row| {
        Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
    })?
    .collect()
}

/// Newest first, like the network API.
pub fn load_messages(
    conn: &Connection,
    peer_id: i64,
    before_id: Option<i32>,
    limit: usize,
) -> rusqlite::Result<Vec<MessageRow>> {
    load_messages_in_range(conn, peer_id, before_id, limit, i32::MIN)
}

/// Keep a filtered page within its confirmed range so a distant cached row
/// cannot cause the next history request to skip the intervening gap.
pub(crate) fn load_messages_in_range(
    conn: &Connection,
    peer_id: i64,
    before_id: Option<i32>,
    limit: usize,
    lower: i32,
) -> rusqlite::Result<Vec<MessageRow>> {
    let mut stmt = conn.prepare_cached(concat!(
        "SELECT ",
        message_columns!(),
        " FROM messages m WHERE peer_id = ?1 AND id < ?2 AND id >= ?4 ORDER BY id DESC LIMIT ?3"
    ))?;
    let bound = before_id.map_or(i64::from(i32::MAX) + 1, i64::from);
    let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
    stmt.query_map(params![peer_id, bound, limit_i64, lower], map_message_row)?
        .collect()
}

/// A quote jump marks the entire returned interval as loaded. Include retained
/// deletions inside it, but never bridge a gap to some unrelated cached row.
/// Bound each side from the anchor outwards so a large local archive only
/// narrows the interval, leaving both outer ranges available to pagination.
pub(crate) fn load_messages_around(
    conn: &Connection,
    peer_id: i64,
    anchor: i32,
    fetched: &[MessageRow],
    per_side: usize,
) -> rusqlite::Result<Vec<MessageRow>> {
    let ids: Vec<i32> = fetched
        .iter()
        .filter(|m| m.peer_id == peer_id)
        .map(|m| m.id)
        .collect();
    // Empty or one-sided response: a distant row cannot establish continuity
    // with the quote. Only a retained copy of the exact anchor is eligible.
    let (lo, hi) = match (ids.iter().min(), ids.iter().max()) {
        (Some(&lo), Some(&hi)) if lo <= anchor && anchor <= hi => (lo, hi),
        _ => (anchor, anchor),
    };
    let encoded = serde_json::to_string(&ids)
        .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
    let mut stmt = conn.prepare_cached(
        concat!("WITH fetched(id) AS (SELECT value FROM json_each(?2)),
              newer AS (
                  SELECT id FROM messages
                  WHERE peer_id = ?1 AND id > ?3 AND id <= ?5
                    AND (deleted = 1 OR id IN (SELECT id FROM fetched))
                  ORDER BY id ASC LIMIT ?6
              ),
              older AS (
                  SELECT id FROM messages
                  WHERE peer_id = ?1 AND id >= ?4 AND id <= ?3
                    AND (deleted = 1 OR id IN (SELECT id FROM fetched))
                  ORDER BY id DESC LIMIT ?6
              )
         SELECT ", message_columns!(), " FROM messages m WHERE peer_id = ?1 AND id IN (SELECT id FROM newer UNION ALL SELECT id FROM older)
         ORDER BY id DESC"),
    )?;
    stmt.query_map(
        params![
            peer_id,
            encoded,
            anchor,
            lo,
            hi,
            i64::try_from(per_side).unwrap_or(i64::MAX)
        ],
        map_message_row,
    )?
    .collect()
}

pub fn load_topic_messages(
    conn: &Connection,
    peer_id: i64,
    topic_id: i32,
    before_id: Option<i32>,
    limit: usize,
) -> rusqlite::Result<Vec<MessageRow>> {
    let clamped = limit.clamp(1, 100) as i64;
    let mut stmt = conn.prepare_cached(
        concat!("SELECT ", message_columns!(), " FROM messages m WHERE peer_id = ?1 AND topic_id = ?2 AND id < ?3 ORDER BY id DESC LIMIT ?4"),
    )?;
    let bound = before_id.map_or(i64::from(i32::MAX) + 1, i64::from);
    stmt.query_map(params![peer_id, topic_id, bound, clamped], map_message_row)?
        .collect()
}

/// Read a bounded quote window using the (peer, topic, id) index. Online,
/// include only confirmed IDs and retained copies in the fetched interval.
/// Offline, use the nearest cached neighbors only when the anchor exists.
pub(crate) fn load_topic_window(
    conn: &Connection,
    peer_id: i64,
    topic_id: i32,
    anchor: i32,
    limit: usize,
    fetched: Option<(&[MessageRow], i32, i32)>,
) -> rusqlite::Result<Vec<MessageRow>> {
    let limit = limit.clamp(1, 100);
    let (rows, lo, hi) = fetched.unwrap_or((&[], 1, i32::MAX));
    let ids: Vec<_> = rows
        .iter()
        .filter(|m| m.peer_id == peer_id)
        .map(|m| m.id)
        .collect();
    let mut stmt = conn.prepare_cached(concat!(
        "WITH fetched(id) AS (SELECT value FROM json_each(?3)),
              newer AS (
                  SELECT id FROM messages
                  WHERE peer_id = ?1 AND topic_id = ?2 AND id > ?4 AND id <= ?6 AND id >= ?5
                    AND (?7 OR deleted = 1 OR id IN (SELECT id FROM fetched))
                  ORDER BY id ASC LIMIT ?8
              ),
              older AS (
                  SELECT id FROM messages
                  WHERE peer_id = ?1 AND topic_id = ?2 AND id <= ?4 AND id >= ?5 AND id <= ?6
                    AND (?7 OR deleted = 1 OR id IN (SELECT id FROM fetched))
                  ORDER BY id DESC LIMIT ?8
              ),
              page AS (
                  SELECT id FROM newer UNION ALL SELECT id FROM older
                  ORDER BY id DESC LIMIT ?8
                  -- Center on the anchor. Take more newer rows if the older side is short.
                  OFFSET MAX(0, (SELECT COUNT(*) FROM newer)
                                - MAX(?8 / 2, ?8 - (SELECT COUNT(*) FROM older)))
              )
         SELECT ",
        message_columns!(),
        " FROM messages m
         WHERE peer_id = ?1 AND id IN (SELECT id FROM page)
           AND (NOT ?7 OR EXISTS (SELECT 1 FROM older WHERE id = ?4))
         ORDER BY id DESC"
    ))?;
    stmt.query_map(
        params![
            peer_id,
            topic_id,
            to_json(&ids),
            anchor,
            lo,
            hi,
            fetched.is_none(),
            limit as i64
        ],
        map_message_row,
    )?
    .collect()
}

pub fn load_deleted_topic_messages(
    conn: &Connection,
    peer_id: i64,
    topic_id: i32,
    min_id: i32,
    before_id: Option<i32>,
) -> rusqlite::Result<Vec<MessageRow>> {
    let mut stmt = conn.prepare_cached(
        concat!("SELECT ", message_columns!(), " FROM messages m WHERE peer_id = ?1 AND topic_id = ?2 AND deleted = 1 AND id >= ?3 AND id < ?4
         ORDER BY id DESC LIMIT 100"),
    )?;
    let bound = before_id.map_or(i64::from(i32::MAX) + 1, i64::from);
    stmt.query_map(params![peer_id, topic_id, min_id, bound], map_message_row)?
        .collect()
}

#[allow(dead_code)]
pub fn backfill_topic_id(
    conn: &Connection,
    peer_id: i64,
    id: i32,
    topic_id: i32,
) -> rusqlite::Result<()> {
    conn.prepare_cached(
        "UPDATE messages SET topic_id = ?3 WHERE peer_id = ?1 AND id = ?2 AND topic_id IS NULL",
    )?
    .execute(params![peer_id, id, topic_id])?;
    Ok(())
}

fn row_str<'a>(row: &'a rusqlite::Row<'_>, idx: usize) -> rusqlite::Result<&'a str> {
    let val = row.get_ref(idx)?;
    val.as_str().map_err(|err| {
        rusqlite::Error::FromSqlConversionFailure(idx, val.data_type(), Box::new(err))
    })
}

fn decode_optional_json<T: serde::de::DeserializeOwned>(
    row: &rusqlite::Row<'_>,
    idx: usize,
) -> rusqlite::Result<Option<T>> {
    match row.get_ref(idx)? {
        rusqlite::types::ValueRef::Null => Ok(None),
        val => {
            let text = val.as_str().map_err(|err| {
                rusqlite::Error::FromSqlConversionFailure(idx, val.data_type(), Box::new(err))
            })?;
            serde_json::from_str(text).map(Some).map_err(|err| {
                rusqlite::Error::FromSqlConversionFailure(idx, val.data_type(), Box::new(err))
            })
        }
    }
}

/// The shared column mapping of the message queries (load and single-row
/// lookup must decode identically — the edit-history path compares an old
/// row against the incoming one field by field).
fn map_message_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<MessageRow> {
    map_message_row_at(row, 0)
}

fn map_message_row_at(row: &rusqlite::Row<'_>, off: usize) -> rusqlite::Result<MessageRow> {
    Ok(MessageRow {
        id: row.get(off)?,
        peer_id: row.get(off + 1)?,
        sender_id: row.get(off + 2)?,
        sender_name: row.get(off + 3)?,
        date: row.get(off + 4)?,
        text: row.get(off + 5)?,
        kind: row.get(off + 6)?,
        outgoing: row.get(off + 7)?,
        edited: row.get(off + 8)?,
        image_w: row.get(off + 9)?,
        image_h: row.get(off + 10)?,
        file_name: row.get(off + 11)?,
        file_size: row.get(off + 12)?,
        playable: row.get(off + 13)?,
        grouped_id: row.get(off + 14)?,
        reactions: decode_reactions(row_str(row, off + 15)?),
        reply_to_id: row.get(off + 16)?,
        entities: decode_entities(row_str(row, off + 17)?),
        web: decode_optional_json(row, off + 18)?,
        duration: row.get(off + 19)?,
        ephemeral: row.get(off + 20)?,
        deleted: row.get(off + 21)?,
        deleted_at: row.get(off + 22)?,
        media_path: row.get(off + 23)?,
        stripped: row.get(off + 24)?,
        fwd_name: row.get(off + 25)?,
        fwd_date: row.get(off + 26)?,
        poll: decode_optional_json(row, off + 27)?,
        comments: row.get(off + 28)?,
        replies_count: row.get(off + 29)?,
        invert_media: row.get(off + 30)?,
        forwards: row.get(off + 31)?,
        inline_keyboard: decode_optional_json(row, off + 32)?,
        rich_content: decode_optional_json(row, off + 33)?,
        export_protected: row.get(off + 34)?,
        topic_id: row.get(off + 35)?,
        edit_date: row.get(off + 36)?,
        service: decode_optional_json(row, off + 37)?,
        media_spoiler: row.get(off + 38)?,
        media_identity: row.get(off + 39)?,
        todo: decode_optional_json(row, off + 40)?,
    })
}

/// One cached message by its primary key. `Ok(None)` is a genuine cache miss;
/// SQL and decode failures remain errors instead of impersonating one.
pub fn get_message_checked(
    conn: &Connection,
    peer_id: i64,
    id: i32,
) -> rusqlite::Result<Option<MessageRow>> {
    conn.prepare_cached(concat!(
        "SELECT ",
        message_columns!(),
        " FROM messages m WHERE peer_id = ?1 AND id = ?2"
    ))?
    .query_row(params![peer_id, id], map_message_row)
    .optional()
}

/// The full album membership currently known to the local account, scoped
/// to this peer. A trimmed or standalone message still has its own disk key.
pub(crate) fn album_media_cache_ids(
    conn: &Connection,
    peer_id: i64,
    id: i32,
) -> rusqlite::Result<Vec<i32>> {
    let mut query = conn.prepare_cached(
        "SELECT id FROM messages
         WHERE peer_id = ?1 AND id > 0 AND grouped_id = (
             SELECT NULLIF(grouped_id, '') FROM messages WHERE peer_id = ?1 AND id = ?2
         ) ORDER BY id",
    )?;
    let mut ids = query
        .query_map(params![peer_id, id], |row| row.get(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if ids.is_empty() {
        ids.push(id);
    }
    Ok(ids)
}

pub(crate) fn export_policy(
    conn: &Connection,
    peer_id: i64,
    id: i32,
) -> rusqlite::Result<(Option<bool>, Option<bool>)> {
    conn.prepare_cached(
        "SELECT (SELECT protected FROM peer_export_policy WHERE peer_id = ?1),
                (SELECT export_protected FROM messages WHERE peer_id = ?1 AND id = ?2)",
    )?
    .query_row(params![peer_id, id], |row| Ok((row.get(0)?, row.get(1)?)))
}

pub(crate) fn set_peer_export_policy(
    conn: &Connection,
    peer_id: i64,
    protected: bool,
) -> rusqlite::Result<()> {
    conn.prepare_cached(
        "INSERT INTO peer_export_policy(peer_id, protected) VALUES(?1, ?2)
         ON CONFLICT(peer_id) DO UPDATE SET protected = excluded.protected
         WHERE protected IS NOT excluded.protected",
    )?
    .execute(params![peer_id, protected])?;
    Ok(())
}

pub(crate) fn set_message_export_policy(
    conn: &Connection,
    peer_id: i64,
    id: i32,
    protected: bool,
) -> rusqlite::Result<()> {
    conn.prepare_cached(
        "UPDATE messages SET export_protected = ?3 WHERE peer_id = ?1 AND id = ?2 AND export_protected IS NOT ?3",
    )?
    .execute(params![peer_id, id, protected])?;
    Ok(())
}

pub fn message_read_at(
    conn: &Connection,
    peer_id: i64,
    message_id: i64,
) -> rusqlite::Result<Option<i64>> {
    conn.prepare_cached("SELECT MIN(at) FROM read_receipts WHERE peer_id = ?1 AND max_id >= ?2")?
        .query_row(params![peer_id, message_id], |row| row.get(0))
}

/// Legacy update-engine wrapper. New storage callers should use the checked
/// form; history reconciliation already does so it cannot reconcile on an
/// indistinguishable SQL failure.
pub fn get_message(conn: &Connection, peer_id: i64, id: i32) -> Option<MessageRow> {
    get_message_checked(conn, peer_id, id).ok().flatten()
}

const MAX_QUOTE_PREVIEWS: usize = 64;
const MAX_QUOTE_TEXT_CHARS: usize = 220;

fn compact_quote_text(raw: &str) -> String {
    let normalized = raw.replace("\r\n", " ").replace(['\n', '\r'], " ");
    if let Some((cutoff, _)) = normalized.char_indices().nth(MAX_QUOTE_TEXT_CHARS) {
        let keep_until = normalized
            .char_indices()
            .nth(MAX_QUOTE_TEXT_CHARS - 1)
            .map_or(cutoff, |(idx, _)| idx);
        let mut out = normalized[..keep_until].to_owned();
        out.push('…');
        out
    } else {
        normalized
    }
}

/// Loads compact quote previews for up to 64 deduplicated message IDs in one
/// chat without fetching heavy JSON columns.
pub fn load_quote_previews(
    conn: &Connection,
    peer_id: i64,
    ids: &[i32],
) -> rusqlite::Result<Vec<QuotePreview>> {
    let mut seen = std::collections::HashSet::with_capacity(ids.len().min(MAX_QUOTE_PREVIEWS));
    let mut unique = Vec::with_capacity(ids.len().min(MAX_QUOTE_PREVIEWS));
    for &id in ids {
        if seen.insert(id) {
            unique.push(id);
            if unique.len() >= MAX_QUOTE_PREVIEWS {
                break;
            }
        }
    }
    if unique.is_empty() {
        return Ok(Vec::new());
    }
    let encoded = to_json(&unique);
    let mut stmt = conn.prepare_cached(
        "SELECT id, sender_id, sender_name, outgoing, text, kind, deleted, entities
         FROM messages
         WHERE peer_id = ?1 AND id IN (SELECT value FROM json_each(?2))",
    )?;
    stmt.query_map(params![peer_id, encoded], |row| {
        let raw_text: String = row.get(4)?;
        Ok(QuotePreview {
            id: row.get(0)?,
            sender_id: row.get(1)?,
            sender_name: row.get(2)?,
            outgoing: row.get(3)?,
            text: compact_quote_text(&mask_cached_preview(&raw_text, row_str(row, 7)?)),
            kind: row.get(5)?,
            deleted: row.get(6)?,
        })
    })?
    .collect()
}

/// Replaces the poll payload of one cached message (live poll updates and
/// vote echoes). Only the two poll columns move — the anti-delete
/// bookkeeping and everything else stay as they are.
pub fn set_poll(conn: &Connection, peer_id: i64, id: i32, poll: &PollData) -> rusqlite::Result<()> {
    conn.prepare_cached(
        "UPDATE messages SET poll_json = ?1, poll_id = ?2 WHERE peer_id = ?3 AND id = ?4",
    )?
    .execute(params![
        serde_json::to_string(poll).unwrap_or_default(),
        poll.poll_id,
        peer_id,
        id,
    ])?;
    Ok(())
}

/// The cached message carrying `poll_id`, for updates that name only the
/// poll (updateMessagePoll's peer/msg_id are optional). The v23 partial
/// index messages_by_poll serves the lookup; `peer_id` narrows it when the
/// update does carry a peer.
#[cfg(test)]
pub fn poll_message_checked(
    conn: &Connection,
    poll_id: i64,
    peer_id: Option<i64>,
) -> rusqlite::Result<Option<(i64, i32)>> {
    let sql = match peer_id {
        Some(_) => "SELECT peer_id, id FROM messages WHERE poll_id = ?1 AND peer_id = ?2 LIMIT 1",
        None => "SELECT peer_id, id FROM messages WHERE poll_id = ?1 LIMIT 1",
    };
    let mut stmt = conn.prepare_cached(sql)?;
    let mut rows = match peer_id {
        Some(peer) => stmt.query(params![poll_id, peer])?,
        None => stmt.query(params![poll_id])?,
    };
    let Some(row) = rows.next()? else {
        return Ok(None);
    };
    Ok(Some((row.get(0)?, row.get(1)?)))
}

/// Legacy lookup for source compatibility; use `poll_message_checked` where
/// a malformed cache must not look like an unknown poll.
#[cfg(test)]
pub fn poll_message(conn: &Connection, poll_id: i64, peer_id: Option<i64>) -> Option<(i64, i32)> {
    poll_message_checked(conn, poll_id, peer_id).ok().flatten()
}

/// One archived version of a message, as it was BEFORE an edit (AyuMode
/// edit history). `date` is the message's own date at that version;
/// `savedAt` is when the edit was observed locally.
#[derive(Clone, Debug, PartialEq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Revision {
    pub text: String,
    pub entities: Vec<Entity>,
    pub date: i64,
    pub saved_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub media: Option<MediaRevision>,
}

/// Metadata of the attachment before an edit. Preserved media paths remain
/// governed by anti-delete retention; revision metadata never owns files.
#[derive(Clone, Debug, PartialEq, Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct MediaRevision {
    pub kind: String,
    pub file_name: String,
    pub file_size: i64,
    pub image_w: i32,
    pub image_h: i32,
    pub duration: i32,
    pub spoiler: bool,
}

impl MediaRevision {
    fn from_message(row: &MessageRow) -> Option<Self> {
        matches!(
            row.kind.as_str(),
            "photo" | "video" | "document" | "animation" | "gif" | "audio" | "voice" | "round"
        )
        .then(|| Self {
            kind: row.kind.clone(),
            file_name: row.file_name.clone(),
            file_size: row.file_size,
            image_w: row.image_w,
            image_h: row.image_h,
            duration: row.duration,
            spoiler: row.media_spoiler,
        })
    }
}

fn media_revision_snapshot(
    conn: &Connection,
    peer_id: i64,
    id: i32,
) -> rusqlite::Result<Option<MediaRevision>> {
    Ok(get_message_checked(conn, peer_id, id)?
        .as_ref()
        .and_then(MediaRevision::from_message))
}

/// Confirm an accepted replacement only while the original cached revision
/// still owns this row. An echo, tombstone or newer device edit wins the race.
pub(crate) fn apply_own_media_edit(
    conn: &Connection,
    row: &MessageRow,
    expected_rev: i64,
) -> rusqlite::Result<()> {
    atomic_write(conn, |conn| {
        let current: Option<i64> = conn.query_row(
            "SELECT local_rev FROM messages WHERE peer_id = ?1 AND id = ?2 AND deleted = 0 AND outgoing = 1",
            params![row.peer_id, row.id], |r| r.get(0),
        ).optional()?;
        if current != Some(expected_rev) {
            return Ok(());
        }
        // Even equal-sized same-format replacements have a distinct server
        // document. Archive once here; the live echo observes this new row.
        if let Some((text, entities, date)) = revision_snapshot(conn, row.peer_id, row.id)? {
            save_revision(
                conn,
                row.peer_id,
                row.id,
                &text,
                &to_json(&entities),
                date,
                unix_now(),
            )?;
        }
        save_messages_live_inner(conn, std::slice::from_ref(row))?;
        // The server document changed even when its name, dimensions, and
        // size happen to match. Do not let a previous attachment's local
        // path or stripped thumbnail survive the replacement.
        conn.execute(
            "UPDATE messages SET media_path = NULL, stripped = ?3 WHERE peer_id = ?1 AND id = ?2 AND deleted = 0",
            params![row.peer_id, row.id, row.stripped],
        )?;
        let preview_text = mask_spoiler_text(&row.text, &row.entities);
        conn.execute("UPDATE dialogs SET last_text = ?2, preview_unverified = 0, last_date = ?3, last_outgoing = 1, live_rev = live_rev + 1 WHERE peer_id = ?1 AND last_id = ?4",
            params![row.peer_id, preview_text, row.date, row.id])?;
        Ok(())
    })
}

/// Archives the previous version of a message before an edit overwrites it.
pub fn save_revision(
    conn: &Connection,
    peer_id: i64,
    message_id: i32,
    text: &str,
    entities_json: &str,
    date: i64,
    saved_at: i64,
) -> rusqlite::Result<()> {
    atomic_write(conn, |conn| {
        conn.prepare_cached(
            "INSERT INTO edited_message (peer_id, message_id, text, entities, date, saved_at, media_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        )?
        .execute(params![
            peer_id,
            message_id,
            text,
            entities_json,
            date,
            saved_at,
            media_revision_snapshot(conn, peer_id, message_id)?
                .map(|media| serde_json::to_string(&media))
                .transpose()
                .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))?
        ])?;
        // Cap exactly 100 versions. Rowid is the deterministic tie-breaker
        // when an update burst observes several edits in the same second.
        conn.prepare_cached(
            "DELETE FROM edited_message WHERE peer_id = ?1 AND message_id = ?2 AND rowid NOT IN (
                 SELECT rowid FROM edited_message WHERE peer_id = ?1 AND message_id = ?2
                 ORDER BY saved_at DESC, rowid DESC LIMIT 100)",
        )?
        .execute(params![peer_id, message_id])?;
        Ok(())
    })
}

/// Records an own edit the server has already accepted: archives the previous
/// version (the same noise filter as the live `CaptureRevision` path) and
/// overwrites `text`/`entities` in ONE transaction, so "Edit history" is
/// complete the moment the command returns — without waiting for the echo
/// update and its 30 ms batch window.
///
/// Idempotent against that echo: a row already holding `new_text`/
/// `new_entities` means the live update got there first, so nothing is
/// archived and nothing is written. `date` is the message's own (send) date at
/// that version; an edit never changes it, so the snapshot's `date` is reused
/// and `saved_at` alone marks when the edit was observed locally.
///
/// Known limitation: if the server normalizes the echo's `entities` (drops a
/// form this account does not support), the live path's `CaptureRevision` sees
/// a snapshot differing from the echo in entities only and archives the
/// just-written version once more — a phantom intermediate revision (v1, v2,
/// v2'). Rare, and nothing is lost: the phantom holds exactly what was sent,
/// so a costly deduplication is not worth it.
pub(crate) fn apply_own_edit(
    conn: &Connection,
    peer_id: i64,
    message_id: i32,
    new_text: &str,
    new_entities: &[Entity],
) -> rusqlite::Result<()> {
    atomic_write(conn, |conn| {
        let Some((old_text, old_entities, old_date)) =
            revision_snapshot(conn, peer_id, message_id)?
        else {
            // The row is not cached yet: the echo update will insert it and
            // capture the revision itself.
            return Ok(());
        };
        if old_text == new_text && old_entities.as_slice() == new_entities {
            return Ok(());
        }
        save_revision(
            conn,
            peer_id,
            message_id,
            &old_text,
            &to_json(&old_entities),
            old_date,
            unix_now(),
        )?;
        conn.prepare_cached(
            "UPDATE messages SET text = ?3, entities = ?4, edited = 1, local_rev = local_rev + 1
             WHERE peer_id = ?1 AND id = ?2",
        )?
        .execute(params![
            peer_id,
            message_id,
            new_text,
            to_json(new_entities)
        ])?;
        conn.prepare_cached(
            "DELETE FROM translations_cache WHERE peer_id = ?1 AND message_id = ?2",
        )?
        .execute(params![peer_id, message_id])?;
        // The edited message may be the dialog's cached preview: refresh it in
        // the same transaction so the chat list does not lag one echo behind.
        // This mirrors the live path's edit branch (updates.rs
        // `update_dialog_previews`): the same `last_id <=` guard, and an edit
        // changes neither the send date (reused from the snapshot) nor the
        // outgoing flag (an own edit is always outgoing).
        let preview_text = mask_spoiler_text(new_text, new_entities);
        conn.prepare_cached(
            "UPDATE dialogs SET last_text = ?2, preview_unverified = 0, last_date = ?3, last_outgoing = 1, last_id = ?4, live_rev = live_rev + 1
             WHERE peer_id = ?1 AND last_id <= ?4",
        )?
        .execute(params![peer_id, preview_text, old_date, message_id])?;
        Ok(())
    })
}

/// The archived versions of one message, newest first, in cap order.
pub fn load_revisions(
    conn: &Connection,
    peer_id: i64,
    message_id: i32,
) -> rusqlite::Result<Vec<Revision>> {
    let mut stmt = conn.prepare_cached(
        "SELECT text, entities, date, saved_at, media_json FROM edited_message
         WHERE peer_id = ?1 AND message_id = ?2 ORDER BY saved_at DESC, rowid DESC",
    )?;
    stmt.query_map(params![peer_id, message_id], |row| {
        Ok(Revision {
            text: row.get(0)?,
            entities: decode_entities(&row.get::<_, String>(1)?),
            date: row.get(2)?,
            saved_at: row.get(3)?,
            media: row
                .get::<_, Option<String>>(4)?
                .and_then(|json| serde_json::from_str(&json).ok()),
        })
    })?
    .collect()
}

#[derive(Clone, Debug, PartialEq)]
pub struct CachedTranslation {
    pub text: String,
    pub entities: Vec<Entity>,
}

pub fn cached_translation(
    conn: &Connection,
    peer_id: i64,
    message_id: i32,
    target_lang: &str,
    provider: &str,
) -> rusqlite::Result<Option<CachedTranslation>> {
    conn.query_row(
        "SELECT text, entities FROM translations_cache
         WHERE peer_id = ?1 AND message_id = ?2 AND target_lang = ?3 AND provider = ?4",
        params![peer_id, message_id, target_lang, provider],
        |row| {
            let text: String = row.get(0)?;
            let raw_entities: String = row.get(1)?;
            let entities = serde_json::from_str::<Vec<Entity>>(&raw_entities).unwrap_or_default();
            Ok(CachedTranslation { text, entities })
        },
    )
    .optional()
}

pub fn save_translation(
    conn: &Connection,
    peer_id: i64,
    message_id: i32,
    target_lang: &str,
    provider: &str,
    text: &str,
    entities: &[Entity],
    created_at: i64,
) -> rusqlite::Result<()> {
    static TR_SAVE_COUNT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let serialized = serde_json::to_string(entities).unwrap_or_else(|_| "[]".to_owned());
    conn.prepare_cached(
        "INSERT OR REPLACE INTO translations_cache
         (peer_id, message_id, target_lang, provider, text, entities, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
    )?
    .execute(params![
        peer_id,
        message_id,
        target_lang,
        provider,
        text,
        serialized,
        created_at
    ])?;
    if TR_SAVE_COUNT.fetch_add(1, std::sync::atomic::Ordering::Relaxed) % 64 == 63 {
        if let Ok(mut trim) = conn.prepare_cached(
            "DELETE FROM translations_cache
             WHERE rowid NOT IN (
                 SELECT rowid FROM translations_cache ORDER BY created_at DESC, rowid DESC LIMIT 5000
             )",
        ) {
            let _ = trim.execute([]);
        }
    }
    Ok(())
}

pub fn clear_translations_cache(conn: &Connection) -> rusqlite::Result<usize> {
    conn.execute("DELETE FROM translations_cache", [])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store;

    fn dialog(id: i64, title: &str) -> DialogRow {
        DialogRow {
            id,
            kind: "user".into(),
            title: title.into(),
            last_text: "hi".into(),
            last_date: 100,
            last_outgoing: false,
            last_id: 0,
            last_sender_id: None,
            last_reply_to_id: None,
            last_reply_sender_id: None,
            unread: 3,
            unread_mark: false,
            pinned: false,
            server_pinned: false,
            server_pin_order: 0,
            archived: false,
            photo_id: None,
            read_outbox: 0,
            read_inbox_max_id: 0,
            unread_reactions: 0,
            muted: false,
            mute_until: 0,
            contact: false,
            bot: false,
            presence: None,
            local_pin_order: 0,
        }
    }

    #[test]
    fn preview_origins_migrate_from_v32_and_v33_without_changing_content_or_unreads() {
        for version in [32, 33] {
            let db = store::open(":memory:").unwrap();
            let mut conn = db.lock().unwrap();
            save_dialogs(
                &mut conn,
                0,
                &[DialogRow {
                    last_id: 2,
                    last_date: 1002,
                    last_text: "latest".into(),
                    ..dialog(1, "group")
                }],
                false,
            )
            .unwrap();
            save_messages(
                &mut conn,
                &[
                    MessageRow {
                        peer_id: 1,
                        sender_id: Some(111),
                        outgoing: false,
                        ..message(1)
                    },
                    MessageRow {
                        peer_id: 1,
                        sender_id: Some(222),
                        outgoing: false,
                        text: "latest".into(),
                        reply_to_id: Some(1),
                        ..message(2)
                    },
                ],
            )
            .unwrap();
            conn.execute_batch(
                "ALTER TABLE dialogs DROP COLUMN last_sender_id;
                ALTER TABLE dialogs DROP COLUMN last_reply_to_id;",
            )
            .unwrap();
            if version == 32 {
                conn.execute_batch("ALTER TABLE messages DROP COLUMN rich_content_json;")
                    .unwrap();
            }
            conn.pragma_update(None, "user_version", version).unwrap();
            store::migrate(&mut conn).unwrap();
            let row = load_dialogs(&conn).unwrap().remove(0);
            assert_eq!(row.last_sender_id, Some(222));
            assert_eq!(row.last_reply_sender_id, Some(111));
            assert_eq!((row.last_text.as_str(), row.unread), ("latest", 3));
        }
    }

    #[test]
    fn local_pins_survive_resync_and_coexist_with_server_pins() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(
            &mut conn,
            0,
            &[dialog(1, "a"), dialog(2, "b"), dialog(3, "c")],
            false,
        )
        .unwrap();
        set_local_pin(&conn, 1, true).unwrap();
        set_local_pin(&conn, 2, true).unwrap();

        // A server page where 3 is pinned server-side and 1/2 are not.
        let page = vec![
            DialogRow {
                pinned: false,
                ..dialog(1, "a")
            },
            DialogRow {
                pinned: false,
                ..dialog(2, "b")
            },
            DialogRow {
                pinned: true,
                ..dialog(3, "c")
            },
        ];
        save_dialogs_with_pins(&mut conn, 0, &page, false, true).unwrap();
        let rows = load_dialogs(&conn).unwrap();
        let find = |id: i64| rows.iter().find(|d| d.id == id).unwrap().clone();
        assert!(
            find(1).pinned && find(2).pinned,
            "local pins survive the full resync"
        );
        assert_eq!(find(1).local_pin_order, 1);
        assert_eq!(find(2).local_pin_order, 2);
        // #011: server pins remain visible alongside local pins in unlimited mode!
        assert!(
            find(3).pinned && find(3).server_pinned,
            "server pins coexist in unlimited mode"
        );
        assert_eq!(find(3).local_pin_order, 0);

        // An incremental page preserves them just the same.
        save_dialogs_with_pins(
            &mut conn,
            3,
            &[DialogRow {
                pinned: false,
                ..dialog(1, "a")
            }],
            false,
            true,
        )
        .unwrap();
        let rows = load_dialogs(&conn).unwrap();
        assert!(rows.iter().find(|d| d.id == 1).unwrap().pinned);

        // Mode off: server pins remain pinned; local-only pins hide without deleting local_pins.
        save_dialogs_with_pins(&mut conn, 0, &page, false, false).unwrap();
        let rows = load_dialogs(&conn).unwrap();
        let find2 = |id: i64| rows.iter().find(|d| d.id == id).unwrap().clone();
        assert!(!find2(1).pinned && !find2(2).pinned && find2(3).pinned);
        assert_eq!(
            find2(1).local_pin_order,
            1,
            "local_pins side table survives mode toggle"
        );
    }

    #[test]
    fn local_pin_order_increments_and_unpin_clears() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(
            &mut conn,
            0,
            &[
                dialog(1, "a"),
                dialog(2, "b"),
                dialog(3, "c"),
                dialog(4, "d"),
            ],
            false,
        )
        .unwrap();
        set_local_pin(&conn, 1, true).unwrap();
        set_local_pin(&conn, 2, true).unwrap();
        set_local_pin(&conn, 3, true).unwrap();
        let order = |id: i64| {
            load_dialogs(&conn)
                .unwrap()
                .iter()
                .find(|d| d.id == id)
                .unwrap()
                .local_pin_order
        };
        assert_eq!((order(1), order(2), order(3)), (1, 2, 3));
        set_local_pin(&conn, 2, false).unwrap();
        let rows = load_dialogs(&conn).unwrap();
        let two = rows.iter().find(|d| d.id == 2).unwrap();
        assert!(!two.pinned && two.local_pin_order == 0);
        // The next pin takes max+1, not the freed slot.
        set_local_pin(&conn, 4, true).unwrap();
        assert_eq!(order(4), 4);
        // #011: Repeating set_local_pin(true) is idempotent (does not bump order).
        set_local_pin(&conn, 1, true).unwrap();
        assert_eq!(order(1), 1);
    }

    #[test]
    fn wave4_server_and_local_pins_are_independent_across_updates_and_unpins() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(
            &mut conn,
            0,
            &[
                DialogRow {
                    pinned: true,
                    server_pinned: true,
                    ..dialog(1, "srv1")
                },
                dialog(2, "loc2"),
                dialog(3, "both3"),
                dialog(4, "plain4"),
            ],
            false,
        )
        .unwrap();
        set_local_pin(&conn, 2, true).unwrap();
        set_local_pin(&conn, 3, true).unwrap();

        // Live server pin update while unlimited_pins = true updates server_pinned/order
        // without clearing local pins.
        sync_server_pinned_order_with_mode(&conn, &[3, 1], true).unwrap();
        let rows = load_dialogs(&conn).unwrap();
        let get = |id: i64| rows.iter().find(|d| d.id == id).unwrap().clone();
        assert!(get(3).server_pinned && get(3).server_pin_order == 1 && get(3).pinned);
        assert!(get(1).server_pinned && get(1).server_pin_order == 2 && get(1).pinned);
        assert!(!get(2).server_pinned && get(2).local_pin_order > 0 && get(2).pinned);

        // Local unpin on a peer that is ALSO server-pinned clears local_pin_order
        // while keeping server_pinned = true and effective pinned = true.
        set_local_pin(&conn, 3, false).unwrap();
        let r3 = load_dialogs(&conn)
            .unwrap()
            .into_iter()
            .find(|d| d.id == 3)
            .unwrap();
        assert_eq!(r3.local_pin_order, 0);
        assert!(r3.server_pinned && r3.pinned);

        // Server unpin on peer 2 (which is local-only) keeps effective pinned in unlimited mode.
        set_server_pin_with_mode(&conn, 2, false, true).unwrap();
        let r2 = load_dialogs(&conn)
            .unwrap()
            .into_iter()
            .find(|d| d.id == 2)
            .unwrap();
        assert!(!r2.server_pinned && r2.local_pin_order > 0 && r2.pinned);

        // Stale generation page fetched BEFORE a live server pin cannot overwrite it.
        let pre_revs = dialog_live_revs(&conn).unwrap();
        set_server_pin_with_mode(&conn, 4, true, true).unwrap();
        save_dialogs_generation_page_with_revs(
            &mut conn,
            0,
            &[DialogRow {
                pinned: false,
                server_pinned: false,
                ..dialog(4, "plain4")
            }],
            false,
            true,
            &pre_revs,
        )
        .unwrap();
        let r4 = load_dialogs(&conn)
            .unwrap()
            .into_iter()
            .find(|d| d.id == 4)
            .unwrap();
        assert!(
            r4.server_pinned && r4.pinned,
            "stale page must not wipe newer server pin"
        );
    }

    #[test]
    fn load_dialogs_by_id_preserves_order_skips_duplicates_and_handles_empty() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let channel = CHANNEL_ID_CEILING - 42;
        let rows = [
            dialog(7, "person"),
            dialog(-4, "group"),
            dialog(channel, "channel"),
        ];
        save_dialogs(&mut conn, 0, &rows, false).unwrap();
        let all = load_dialogs(&conn).unwrap();
        assert!(load_dialogs_by_id(&conn, &[]).unwrap().is_empty());
        let subset = load_dialogs_by_id(&conn, &[channel, 99, channel, 7]).unwrap();
        assert_eq!(subset, vec![all[2].clone(), all[0].clone()]);
    }

    #[test]
    fn load_dialogs_by_id_limits_distinct_requested_keys() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(
            &mut conn,
            0,
            &[dialog(500, "included"), dialog(501, "excluded")],
            false,
        )
        .unwrap();
        let ids: Vec<_> = (1..=501).flat_map(|id| [id, id]).collect();
        let rows = load_dialogs_by_id(&conn, &ids).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, 500);
    }

    #[test]
    fn load_dialogs_bounded_returns_top_n_in_position_order() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(
            &mut conn,
            0,
            &[dialog(1, "a"), dialog(2, "b"), dialog(3, "c")],
            false,
        )
        .unwrap();
        let bounded = load_dialogs_bounded(&conn, 2).unwrap();
        assert_eq!(bounded.len(), 2);
        assert_eq!(bounded[0].id, 1);
        assert_eq!(bounded[1].id, 2);

        let page2 = load_dialogs_page(&conn, 2, 2).unwrap();
        assert_eq!(page2.len(), 1);
        assert_eq!(page2[0].id, 3);
    }

    #[test]
    fn server_pins_persist_sync_order_and_fill_missing_local_pins() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(
            &mut conn,
            0,
            &[dialog(1, "a"), dialog(2, "b"), dialog(3, "c")],
            false,
        )
        .unwrap();

        set_server_pin(&conn, 2, true).unwrap();
        assert!(
            load_dialogs(&conn)
                .unwrap()
                .iter()
                .find(|d| d.id == 2)
                .unwrap()
                .pinned
        );
        set_server_pin(&conn, 2, false).unwrap();
        assert!(
            !load_dialogs(&conn)
                .unwrap()
                .iter()
                .find(|d| d.id == 2)
                .unwrap()
                .pinned
        );

        sync_server_pinned_order(&conn, &[3, 1]).unwrap();
        let rows = load_dialogs(&conn).unwrap();
        assert!(rows.iter().find(|d| d.id == 3).unwrap().pinned);
        assert!(rows.iter().find(|d| d.id == 1).unwrap().pinned);
        assert!(!rows.iter().find(|d| d.id == 2).unwrap().pinned);

        set_local_pin(&conn, 2, true).unwrap();
        let present = std::collections::HashSet::from([1_i64, 3_i64]);
        let missing = load_missing_local_pinned_dialogs(&conn, &present).unwrap();
        assert_eq!(missing.iter().map(|d| d.id).collect::<Vec<_>>(), vec![2]);
    }

    #[test]
    fn returned_page_carries_local_pins_after_overlay() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(1, "a"), dialog(2, "b")], false).unwrap();
        set_local_pin(&conn, 2, true).unwrap();
        // A fresh server page knows nothing about the local pin; the store
        // preserves it, and the overlay must put it back onto the page the
        // window replaces its list with.
        let mut page = vec![dialog(1, "a"), dialog(2, "b")];
        save_dialogs_with_pins(&mut conn, 0, &page, false, true).unwrap();
        overlay_local_pins(&conn, &mut page).unwrap();
        assert!(!page[0].pinned);
        assert!(page[1].pinned);
        assert_eq!(page[1].local_pin_order, 1);
    }

    #[test]
    fn removed_chats_are_not_re_pinned_by_resync() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(1, "a"), dialog(2, "b")], false).unwrap();
        set_local_pin(&conn, 1, true).unwrap();
        archive_chat(&conn, 1).unwrap();
        save_dialogs_with_pins(&mut conn, 0, &[dialog(2, "b")], true, true).unwrap();
        let rows = load_dialogs(&conn).unwrap();
        let one = rows.iter().find(|d| d.id == 1).unwrap();
        assert!(!one.pinned, "a removed chat stays unpinned");
        assert_eq!(one.local_pin_order, 0);
    }

    #[test]
    fn ghost_marker_survives_a_multi_page_full_resync() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(1, "a"), dialog(2, "b")], false).unwrap();
        set_ghost_read(&conn, 2, true).unwrap();
        // Default mode: page 1 of the full resync DELETEs every row — peer 2
        // is not back yet, so its dialogs row (and the old per-page marker
        // collection) would be gone.
        save_dialogs(&mut conn, 0, &[dialog(1, "a")], false).unwrap();
        // Page 2 returns peer 2 with the server's stale unread.
        save_dialogs(
            &mut conn,
            1,
            &[DialogRow {
                unread: 5,
                ..dialog(2, "b")
            }],
            false,
        )
        .unwrap();
        let rows = load_dialogs(&conn).unwrap();
        let two = rows.iter().find(|d| d.id == 2).unwrap();
        assert_eq!(two.unread, 0, "the ghost zero survives the page gap");
        // A new message clears the marker in BOTH stores.
        bump_unread(&conn, 2, 1).unwrap();
        save_dialogs(
            &mut conn,
            0,
            &[
                dialog(1, "a"),
                DialogRow {
                    unread: 7,
                    ..dialog(2, "b")
                },
            ],
            false,
        )
        .unwrap();
        let rows = load_dialogs(&conn).unwrap();
        assert_eq!(rows.iter().find(|d| d.id == 2).unwrap().unread, 7);
    }

    #[test]
    fn local_pins_survive_a_multi_page_resync_in_both_modes() {
        for preserve in [false, true] {
            let db = store::open(":memory:").unwrap();
            let mut conn = db.lock().unwrap();
            save_dialogs(
                &mut conn,
                0,
                &[dialog(1, "a"), dialog(2, "b"), dialog(3, "c")],
                preserve,
            )
            .unwrap();
            set_local_pin(&conn, 3, true).unwrap();
            // Page 1 of the resync does not return the pinned chat (DELETE
            // mode removes its row; preserve mode provisionally marks it).
            save_dialogs_with_pins(
                &mut conn,
                0,
                &[dialog(1, "a"), dialog(2, "b")],
                preserve,
                true,
            )
            .unwrap();
            // Page 2 returns it with no server pin.
            save_dialogs_with_pins(&mut conn, 2, &[dialog(3, "c")], preserve, true).unwrap();
            let rows = load_dialogs(&conn).unwrap();
            let three = rows.iter().find(|d| d.id == 3).unwrap();
            assert!(
                three.pinned,
                "preserve={preserve}: the pin survives the page gap"
            );
            assert_eq!(three.local_pin_order, 1);
        }
    }

    #[test]
    fn parking_survives_a_hole_in_the_reserved_range() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(
            &mut conn,
            0,
            &[
                dialog(1, "a"),
                dialog(2, "b"),
                dialog(3, "c"),
                dialog(4, "d"),
            ],
            true,
        )
        .unwrap();
        // An interrupted full resync: everything removed and parked, the
        // finalize never ran.
        save_dialogs(&mut conn, 0, &[], true).unwrap();
        // The user forgets one removed chat — a hole in the reserved range.
        forget_chat(&mut conn, 4).unwrap();
        // The next preserve-resync must park the remaining three without a
        // UNIQUE collision (the old single-phase move failed permanently).
        save_dialogs(&mut conn, 0, &[dialog(5, "e")], true).unwrap();
        let removed: i64 = conn
            .query_row("SELECT COUNT(*) FROM dialogs WHERE removed = 1", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(removed, 3);
        let live: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM dialogs WHERE removed = 0 AND peer_id = 5",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(live, 1);
    }

    #[test]
    fn preserved_media_survives_hard_delete() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(&mut conn, &[message(1), message(2)]).unwrap();
        // A burned row with save_ttl: media preserved, row flagged deleted.
        conn.execute(
            "UPDATE messages SET media_path = '/kept.jpg', deleted = 1 WHERE peer_id = 7 AND id = 1",
            [],
        )
        .unwrap();
        // The server deletion arrives with save_deleted OFF (hard delete).
        delete_messages(&mut conn, false, Some(7), &[1, 2]).unwrap();
        let kept = load_messages(&conn, 7, None, 10).unwrap();
        assert_eq!(kept.len(), 1, "the preserved-media row stays reachable");
        assert_eq!(kept[0].id, 1);
        assert_eq!(kept[0].media_path.as_deref(), Some("/kept.jpg"));
    }

    #[test]
    fn forget_chat_clears_the_durable_side_rows() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(1, "a"), dialog(2, "b")], false).unwrap();
        set_ghost_read(&conn, 1, true).unwrap();
        set_local_pin(&conn, 1, true).unwrap();
        forget_chat(&mut conn, 1).unwrap();
        let ghosts: i64 = conn
            .query_row("SELECT COUNT(*) FROM ghost_read_peers", [], |r| r.get(0))
            .unwrap();
        let pins: i64 = conn
            .query_row("SELECT COUNT(*) FROM local_pins", [], |r| r.get(0))
            .unwrap();
        assert_eq!((ghosts, pins), (0, 0), "the side rows die with the chat");
        // A returning chat is neither silenced nor re-pinned by stale markers.
        save_dialogs_with_pins(
            &mut conn,
            0,
            &[DialogRow {
                unread: 4,
                ..dialog(1, "a")
            }],
            false,
            true,
        )
        .unwrap();
        let rows = load_dialogs(&conn).unwrap();
        let one = rows.iter().find(|d| d.id == 1).unwrap();
        assert_eq!(one.unread, 4);
        assert!(!one.pinned);
    }

    #[test]
    fn history_resync_spares_preserved_media_with_save_off() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(&mut conn, &[message(1), message(2), message(3)]).unwrap();
        conn.execute(
            "UPDATE messages SET media_path = '/kept.jpg', deleted = 1 WHERE peer_id = 7 AND id = 1",
            [],
        )
        .unwrap();
        // A server page that no longer contains the burned id 1, save_deleted OFF.
        sync_history_page(&mut conn, false, 7, None, 10, &[message(2), message(3)]).unwrap();
        let kept = load_messages(&conn, 7, None, 10).unwrap();
        assert!(
            kept.iter()
                .any(|m| m.id == 1 && m.media_path.as_deref() == Some("/kept.jpg")),
            "the burn chip survives the history resync"
        );
    }

    fn message(id: i32) -> MessageRow {
        MessageRow {
            id,
            peer_id: 7,
            sender_id: Some(7),
            sender_name: "Ann".into(),
            date: 1000 + i64::from(id),
            text: format!("message {id}"),
            kind: "text".into(),
            outgoing: id % 2 == 0,
            edited: false,
            edit_date: None,
            image_w: 0,
            image_h: 0,
            file_name: String::new(),
            file_size: 0,
            playable: false,
            grouped_id: None,
            reactions: Vec::new(),
            reply_to_id: None,
            entities: Vec::new(),
            web: None,
            duration: 0,
            deleted: false,
            deleted_at: None,
            media_path: None,
            media_identity: None,
            ephemeral: false,
            stripped: None,
            fwd_name: String::new(),
            fwd_date: 0,
            poll: None,
            comments: false,
            replies_count: 0,
            invert_media: false,
            forwards: 0,
            inline_keyboard: None,
            rich_content: None,
            service: None,
            media_spoiler: false,
            todo: None,
            export_protected: None,
            topic_id: None,
        }
    }

    #[test]
    fn v50_media_identity_backfill_keeps_media_path_until_identity_changes() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        let pre_v50 = MessageRow {
            kind: "photo".into(),
            media_identity: None,
            file_name: "old.jpg".into(),
            file_size: 120,
            image_w: 640,
            image_h: 480,
            media_path: Some("media/old.jpg".into()),
            stripped: Some("old-thumb".into()),
            edited: true,
            edit_date: Some(100),
            ..message(42)
        };
        save_messages_inner(&conn, std::slice::from_ref(&pre_v50)).unwrap();

        // (a) Backfilling None -> Some("photo:42") with identical metadata via
        // snapshot, live, and edit paths must preserve media_path and not record
        // a bogus edited_message revision.
        let with_identity = MessageRow {
            media_identity: Some("photo:42".into()),
            media_path: None,
            stripped: None,
            ..pre_v50.clone()
        };
        save_messages_inner(&conn, std::slice::from_ref(&with_identity)).unwrap();
        let after_snapshot = get_message_checked(&conn, 7, 42).unwrap().unwrap();
        assert_eq!(after_snapshot.media_identity.as_deref(), Some("photo:42"));
        assert_eq!(after_snapshot.media_path.as_deref(), Some("media/old.jpg"));
        assert_eq!(after_snapshot.stripped.as_deref(), Some("old-thumb"));
        assert!(load_revisions(&conn, 7, 42).unwrap().is_empty());

        // Reset media_identity to NULL to verify live and edit backfill paths too.
        conn.execute(
            "UPDATE messages SET media_identity = NULL WHERE peer_id = 7 AND id = 42",
            [],
        )
        .unwrap();
        save_messages_live_inner(&conn, std::slice::from_ref(&with_identity)).unwrap();
        let after_live = get_message_checked(&conn, 7, 42).unwrap().unwrap();
        assert_eq!(after_live.media_identity.as_deref(), Some("photo:42"));
        assert_eq!(after_live.media_path.as_deref(), Some("media/old.jpg"));
        assert_eq!(after_live.stripped.as_deref(), Some("old-thumb"));
        assert!(load_revisions(&conn, 7, 42).unwrap().is_empty());

        conn.execute(
            "UPDATE messages SET media_identity = NULL WHERE peer_id = 7 AND id = 42",
            [],
        )
        .unwrap();
        save_live_edit_inner(&conn, &with_identity).unwrap();
        let after_edit = get_message_checked(&conn, 7, 42).unwrap().unwrap();
        assert_eq!(after_edit.media_identity.as_deref(), Some("photo:42"));
        assert_eq!(after_edit.media_path.as_deref(), Some("media/old.jpg"));
        assert_eq!(after_edit.stripped.as_deref(), Some("old-thumb"));
        assert!(load_revisions(&conn, 7, 42).unwrap().is_empty());

        // (b) Once media_identity is populated, a live edit changing it to a
        // different non-null ID with identical metadata clears media_path and
        // archives a revision.
        let replaced = MessageRow {
            media_identity: Some("photo:99".into()),
            media_path: None,
            stripped: Some("new-thumb".into()),
            edit_date: Some(200),
            ..with_identity
        };
        save_live_edit_inner(&conn, &replaced).unwrap();
        let after_replace = get_message_checked(&conn, 7, 42).unwrap().unwrap();
        assert_eq!(after_replace.media_identity.as_deref(), Some("photo:99"));
        assert_eq!(after_replace.media_path, None);
        assert_eq!(after_replace.stripped.as_deref(), Some("new-thumb"));
        assert_eq!(load_revisions(&conn, 7, 42).unwrap().len(), 1);
    }

    #[test]
    fn gif_media_revisions_are_kept_and_own_replacement_clears_old_media_cache() {
        let old = MessageRow {
            kind: "gif".into(),
            file_name: "old.gif".into(),
            file_size: 16,
            media_path: Some("cache/messages/7_2.jpg".into()),
            stripped: Some("old-thumbnail".into()),
            edited: true,
            edit_date: Some(100),
            ..message(2)
        };
        let revision = MediaRevision::from_message(&old).expect("GIF is media");
        assert_eq!(revision.kind, "gif");

        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        save_messages_live_inner(&conn, std::slice::from_ref(&old)).unwrap();
        let expected_rev: i64 = conn
            .query_row(
                "SELECT local_rev FROM messages WHERE peer_id = 7 AND id = 2",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let replacement = MessageRow {
            kind: "video".into(),
            file_name: "new.mp4".into(),
            file_size: 32,
            media_path: None,
            stripped: None,
            edited: true,
            edit_date: Some(200),
            ..old
        };
        apply_own_media_edit(&conn, &replacement, expected_rev).unwrap();

        let saved = get_message_checked(&conn, 7, 2).unwrap().unwrap();
        assert_eq!(saved.kind, "video");
        assert_eq!(saved.media_path, None);
        assert_eq!(saved.stripped, None);
    }

    #[test]
    fn replacing_photo_with_document_clears_old_stripped_thumbnail() {
        let old = MessageRow {
            kind: "photo".into(),
            file_name: "old.jpg".into(),
            file_size: 16,
            media_path: Some("cache/messages/7_2.jpg".into()),
            stripped: Some("old-photo-thumbnail".into()),
            ..message(2)
        };
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        save_messages_live_inner(&conn, std::slice::from_ref(&old)).unwrap();
        let expected_rev: i64 = conn
            .query_row(
                "SELECT local_rev FROM messages WHERE peer_id = 7 AND id = 2",
                [],
                |row| row.get(0),
            )
            .unwrap();

        let replacement = MessageRow {
            kind: "document".into(),
            file_name: "replacement.pdf".into(),
            file_size: 32,
            media_path: None,
            stripped: None,
            edited: true,
            edit_date: Some(200),
            ..old
        };
        apply_own_media_edit(&conn, &replacement, expected_rev).unwrap();

        let saved = get_message_checked(&conn, 7, 2).unwrap().unwrap();
        assert_eq!(saved.kind, "document");
        assert_eq!(saved.media_path, None);
        assert_eq!(saved.stripped, None);
    }

    #[test]
    fn history_media_replacements_invalidate_local_cache_path_and_old_thumbnail() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();

        let old = MessageRow {
            kind: "photo".into(),
            file_name: "old.jpg".into(),
            file_size: 100,
            image_w: 640,
            image_h: 480,
            media_path: Some("cache/messages/7_2.jpg".into()),
            stripped: Some("old-photo-thumbnail".into()),
            edited: true,
            edit_date: Some(100),
            ..message(2)
        };
        save_messages(&mut conn, std::slice::from_ref(&old)).unwrap();

        // An offline history sync reports a photo -> document edit.
        let document = MessageRow {
            kind: "document".into(),
            file_name: "report.pdf".into(),
            file_size: 200,
            image_w: 0,
            image_h: 0,
            media_path: None,
            stripped: None,
            edit_date: Some(200),
            ..old.clone()
        };
        sync_history_page(
            &mut conn,
            true,
            7,
            None,
            1,
            std::slice::from_ref(&document),
        )
        .unwrap();
        let saved = get_message_checked(&conn, 7, 2).unwrap().unwrap();
        assert_eq!(saved.kind, "document");
        assert_eq!(saved.media_path, None);
        assert_eq!(saved.stripped, None);

        // A second photo with the same kind but a different server-visible
        // media identity must also drop both the cached file and old blur.
        let old_photo = MessageRow {
            kind: "photo".into(),
            file_name: "old.jpg".into(),
            file_size: 300,
            image_w: 1280,
            image_h: 720,
            media_path: Some("cache/messages/7_3-old.jpg".into()),
            stripped: Some("old-photo-thumbnail".into()),
            edited: true,
            edit_date: Some(100),
            ..message(3)
        };
        save_messages(&mut conn, std::slice::from_ref(&old_photo)).unwrap();
        let replacement = MessageRow {
            file_name: "newer.jpg".into(),
            file_size: 400,
            image_w: 1920,
            image_h: 1080,
            media_path: None,
            stripped: Some("new-photo-thumbnail".into()),
            edit_date: Some(200),
            ..old_photo
        };
        sync_history_page(
            &mut conn,
            true,
            7,
            None,
            1,
            std::slice::from_ref(&replacement),
        )
        .unwrap();

        let saved = get_message_checked(&conn, 7, 3).unwrap().unwrap();
        assert_eq!(saved.kind, "photo");
        assert_eq!(saved.media_path, None);
        assert_eq!(saved.stripped.as_deref(), Some("new-photo-thumbnail"));
    }

    #[test]
    fn offline_history_caption_edit_preserves_cached_media_and_refreshes_thumbnail() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let original = MessageRow {
            kind: "photo".into(),
            file_name: "photo.jpg".into(),
            file_size: 120,
            image_w: 640,
            image_h: 480,
            media_path: Some("cache/messages/7_4.jpg".into()),
            stripped: Some("original-thumbnail".into()),
            edited: true,
            edit_date: Some(10),
            ..message(4)
        };
        save_messages(&mut conn, std::slice::from_ref(&original)).unwrap();

        let caption_edit = MessageRow {
            text: "caption after reconnect".into(),
            media_path: None,
            stripped: None,
            edit_date: Some(20),
            ..original.clone()
        };
        sync_history_page(
            &mut conn,
            true,
            7,
            None,
            1,
            std::slice::from_ref(&caption_edit),
        )
        .unwrap();

        let saved = get_message_checked(&conn, 7, 4).unwrap().unwrap();
        assert_eq!(saved.text, "caption after reconnect");
        assert_eq!(saved.media_path.as_deref(), Some("cache/messages/7_4.jpg"));
        assert_eq!(saved.stripped.as_deref(), Some("original-thumbnail"));

        let refreshed_caption = MessageRow {
            text: "caption after reconnect, refreshed preview".into(),
            stripped: Some("refreshed-thumbnail".into()),
            edit_date: Some(30),
            ..caption_edit
        };
        sync_history_page(
            &mut conn,
            true,
            7,
            None,
            1,
            std::slice::from_ref(&refreshed_caption),
        )
        .unwrap();

        let saved = get_message_checked(&conn, 7, 4).unwrap().unwrap();
        assert_eq!(saved.media_path.as_deref(), Some("cache/messages/7_4.jpg"));
        assert_eq!(saved.stripped.as_deref(), Some("refreshed-thumbnail"));
    }

    #[test]
    fn service_and_media_spoiler_roundtrip_survive_cache_and_authoritative_edits() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let mut row = MessageRow {
            kind: "service".into(),
            service: Some(crate::service::ServiceAction::PhotoChanged),
            media_spoiler: true,
            ..message(991)
        };
        save_messages(&mut conn, &[row.clone()]).unwrap();
        let cached = get_message(&conn, 7, 991).unwrap();
        assert_eq!(cached.service, row.service);
        assert!(cached.media_spoiler);
        assert!(load_messages(&conn, 7, None, 10).unwrap()[0].media_spoiler);
        row.service = None; // An older client snapshot must not erase action metadata.
        save_messages(&mut conn, &[row.clone()]).unwrap();
        assert_eq!(get_message(&conn, 7, 991).unwrap().service, cached.service);
        row.edited = true;
        row.edit_date = Some(1_000_000);
        row.media_spoiler = false;
        save_messages(&mut conn, &[row]).unwrap();
        assert!(!get_message(&conn, 7, 991).unwrap().media_spoiler);
    }

    #[test]
    fn translation_from_evicted_message_cannot_follow_a_refetched_edit() {
        for history in [false, true] {
            let db = store::open(":memory:").unwrap();
            let mut conn = db.lock().unwrap();
            save_messages(&mut conn, &[message(1), message(2)]).unwrap();
            for (peer, id) in [(7, 1), (7, 2), (8, 1)] {
                save_translation(&conn, peer, id, "ru", "google", "старое", &[], 100).unwrap();
            }
            trim_live_messages(&conn, 7, 1).unwrap();
            assert!(get_message(&conn, 7, 1).is_none());
            let edited = MessageRow {
                text: "updated".into(),
                edited: true,
                ..message(1)
            };
            if history {
                sync_history_page(&mut conn, false, 7, Some(2), 1, &[edited]).unwrap();
            } else {
                save_messages_live_inner(&conn, &[edited]).unwrap();
            }
            assert!(
                cached_translation(&conn, 7, 1, "ru", "google")
                    .unwrap()
                    .is_none()
            );
            for (peer, id) in [(7, 2), (8, 1)] {
                assert!(
                    cached_translation(&conn, peer, id, "ru", "google")
                        .unwrap()
                        .is_some()
                );
            }
        }
    }

    fn local_channel_fixture(conn: &Connection) -> LocalChannelRow {
        let channel = LocalChannelRow {
            peer_id: CHANNEL_ID_CEILING - 12,
            access_hash: 9,
            username: "posts".into(),
            title: "Posts".into(),
            photo_id: None,
            last_msg_id: 10,
            unread_count: 0,
            last_text: "10".into(),
            last_date: 100,
            added_at: 1,
            subscription_id: String::new(),
            read_through_id: 10,
        };
        upsert_local_channel(conn, &channel).unwrap();
        list_local_channels(conn).unwrap().pop().unwrap()
    }

    #[test]
    fn storage_finish_refresh_retires_evicted_unreads_and_pins_only_in_confirmed_range() {
        for keep in [false, true] {
            let db = store::open(":memory:").unwrap();
            let mut conn = db.lock().unwrap();
            let channel = local_channel_fixture(&conn);
            let peer_id = channel.peer_id;
            let post = |id| MessageRow {
                peer_id,
                ..message(id)
            };
            let rows = [post(11), post(12), post(13), post(14)];
            assert_eq!(
                save_local_channel_page_in_tx(&conn, peer_id, None, None, &rows, false).unwrap(),
                4
            );
            for id in [11, 12, 13] {
                set_local_message_pin(&mut conn, peer_id, id, true, 50).unwrap();
                save_translation(&conn, peer_id, id, "ru", "google", "пост", &[], 50).unwrap();
            }
            trim_live_messages(&conn, peer_id, 1).unwrap();
            let snapshot = local_channel_snapshot(&conn, &channel).unwrap().unwrap();
            let present = [13, 14].into_iter().collect();
            let reconcile = || {
                reconcile_local_channel_deleted_in_tx(
                    &conn, peer_id, 12, &snapshot, &present, keep, 123,
                )
                .unwrap()
            };
            assert_eq!(reconcile(), 1);
            assert_eq!(reconcile(), 0, "replaying a page must not decrement twice");
            assert_eq!(list_local_channels(&conn).unwrap()[0].unread_count, 3);
            let pins = list_local_message_pins(&conn, peer_id).unwrap();
            assert_eq!(
                pins.iter().map(|pin| pin.message_id).collect::<Vec<_>>(),
                [13, 11]
            );
            assert!(
                cached_translation(&conn, peer_id, 11, "ru", "google")
                    .unwrap()
                    .is_some()
            );
            assert!(
                cached_translation(&conn, peer_id, 13, "ru", "google")
                    .unwrap()
                    .is_some()
            );
            if !keep {
                assert!(
                    cached_translation(&conn, peer_id, 12, "ru", "google")
                        .unwrap()
                        .is_none()
                );
            }
            assert_eq!(
                save_local_channel_page_in_tx(&conn, peer_id, None, None, &[post(12)], false)
                    .unwrap(),
                0
            );
            assert_eq!(
                get_message(&conn, peer_id, 12).map(|row| row.deleted),
                keep.then_some(true)
            );
        }
    }

    #[test]
    fn storage_finish_history_removes_evicted_pin_even_with_an_empty_live_cache() {
        for keep in [false, true] {
            let db = store::open(":memory:").unwrap();
            let mut conn = db.lock().unwrap();
            save_messages(&mut conn, &[message(1), message(2)]).unwrap();
            for id in [1, 2] {
                set_local_message_pin(&mut conn, 7, id, true, 50).unwrap();
            }
            trim_live_messages(&conn, 7, 0).unwrap();
            sync_history_page(&mut conn, keep, 7, Some(2), 10, &[]).unwrap();
            let pins = list_local_message_pins(&conn, 7).unwrap();
            assert_eq!(
                pins.iter().map(|pin| pin.message_id).collect::<Vec<_>>(),
                [2]
            );
            save_messages(&mut conn, &[message(1)]).unwrap();
            assert_eq!(
                get_message(&conn, 7, 1).map(|row| row.deleted),
                keep.then_some(true)
            );
        }
    }

    #[test]
    fn storage_finish_removed_dialog_clears_server_pin_for_cached_and_search_rows() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(7, "Канал")], false).unwrap();
        set_server_pin(&conn, 7, true).unwrap();
        assert!(dialog_server_pinned(&conn, 7).unwrap());
        archive_chat(&conn, 7).unwrap();
        for row in [
            load_removed(&conn).unwrap().remove(0),
            search_dialogs(&conn, "канал", 1).unwrap().remove(0),
        ] {
            assert!(row.archived);
            assert!(!row.pinned && !row.server_pinned);
            assert_eq!(row.server_pin_order, 0);
        }
    }

    #[test]
    fn storage_finish_trim_during_request_retires_only_tracked_snapshot_ids() {
        for (refresh, keep) in [(true, false), (true, true), (false, false), (false, true)] {
            let db = store::open(":memory:").unwrap();
            let mut conn = db.lock().unwrap();
            let channel = local_channel_fixture(&conn);
            let peer = channel.peer_id;
            let post = |id| MessageRow {
                peer_id: peer,
                ..message(id)
            };
            let rows = [post(11), post(12), post(14)];
            save_local_channel_page_in_tx(&conn, peer, None, None, &rows, false).unwrap();
            set_local_message_pin(&mut conn, peer, 12, true, 50).unwrap();
            let snapshot = if refresh {
                local_channel_snapshot(&conn, &channel).unwrap().unwrap()
            } else {
                history_snapshot(&conn, peer, Some(15)).unwrap()
            };
            // A different page fills a gap, then cache pressure evicts both posts.
            save_local_channel_page_in_tx(&conn, peer, None, None, &[post(13)], false).unwrap();
            set_local_message_pin(&mut conn, peer, 13, true, 51).unwrap();
            save_translation(&conn, peer, 13, "ru", "google", "новое", &[], 51).unwrap();
            trim_live_messages(&conn, peer, 0).unwrap();
            let tx = conn.transaction().unwrap();
            if refresh {
                let present = [11, 14].into_iter().collect();
                let count = reconcile_local_channel_deleted_in_tx(
                    &tx, peer, 11, &snapshot, &present, keep, 123,
                )
                .unwrap();
                assert_eq!(count, 1);
            } else {
                let result =
                    sync_history_page_in_tx(&tx, keep, peer, 2, &[post(14), post(11)], snapshot)
                        .unwrap();
                assert_eq!(result.deleted_ids, [12]);
            }
            tx.commit().unwrap();
            let pins = list_local_message_pins(&conn, peer).unwrap();
            assert_eq!(
                pins.iter().map(|pin| pin.message_id).collect::<Vec<_>>(),
                [13]
            );
            assert_eq!(list_local_channels(&conn).unwrap()[0].unread_count, 3);
            assert!(
                cached_translation(&conn, peer, 13, "ru", "google")
                    .unwrap()
                    .is_some()
            );
            assert!(!is_tombstoned(&conn, peer, 13).unwrap());
            save_local_channel_page_in_tx(&conn, peer, None, None, &[post(12)], false).unwrap();
            assert_eq!(
                get_message(&conn, peer, 12).map(|row| row.deleted),
                keep.then_some(true)
            );
        }
    }

    #[test]
    fn storage_finish_failed_refresh_rolls_back_evicted_post_deletion() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let channel = local_channel_fixture(&conn);
        let peer = channel.peer_id;
        let post = MessageRow {
            peer_id: peer,
            ..message(11)
        };
        save_local_channel_page_in_tx(&conn, peer, None, None, &[post], false).unwrap();
        set_local_message_pin(&mut conn, peer, 11, true, 50).unwrap();
        save_translation(&conn, peer, 11, "ru", "google", "пост", &[], 50).unwrap();
        trim_live_messages(&conn, peer, 0).unwrap();
        let snapshot = local_channel_snapshot(&conn, &channel).unwrap().unwrap();
        conn.execute_batch(
            "CREATE TEMP TRIGGER fail_unread BEFORE UPDATE OF unread_count ON local_channels
             BEGIN SELECT RAISE(ABORT, 'unread failure'); END;",
        )
        .unwrap();
        let tx = conn.transaction().unwrap();
        let error = reconcile_local_channel_deleted_in_tx(
            &tx,
            peer,
            11,
            &snapshot,
            &Default::default(),
            false,
            123,
        )
        .unwrap_err();
        assert!(error.to_string().contains("unread failure"));
        tx.rollback().unwrap();
        assert!(!is_tombstoned(&conn, peer, 11).unwrap());
        assert_eq!(
            list_local_message_pins(&conn, peer).unwrap()[0].message_id,
            11
        );
        assert!(
            cached_translation(&conn, peer, 11, "ru", "google")
                .unwrap()
                .is_some()
        );
        assert_eq!(list_local_channels(&conn).unwrap()[0].unread_count, 1);
    }

    #[test]
    fn storage_finish_inbox_pin_preserves_relative_archive_order() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let rows = (1..=5)
            .map(|id| DialogRow {
                archived: id % 2 == 1,
                ..dialog(id, "Row")
            })
            .collect::<Vec<_>>();
        save_dialogs(&mut conn, 0, &rows, false).unwrap();
        set_server_pin(&conn, 4, true).unwrap();
        let rows = load_dialogs(&conn).unwrap();
        assert_eq!(
            rows.iter()
                .filter(|d| d.archived)
                .map(|d| d.id)
                .collect::<Vec<_>>(),
            [1, 3, 5]
        );
        assert_eq!(
            rows.iter()
                .filter(|d| !d.archived)
                .map(|d| d.id)
                .collect::<Vec<_>>(),
            [4, 2]
        );
    }

    #[test]
    fn storage_meta_archive_updates_live_dialogs_but_keeps_removed_copies_archived() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(7, "A"), dialog(8, "B")], false).unwrap();
        set_server_pin(&conn, 7, true).unwrap();
        let before = dialog_live_revs(&conn).unwrap();
        set_dialog_archived(&conn, 7, true).unwrap();
        assert_eq!(unread_unmuted(&conn).unwrap(), 3);
        assert!(dialog_server_pinned(&conn, 7).unwrap());
        let after = dialog_live_revs(&conn).unwrap();
        assert_eq!(after[&7], before[&7] + 1);
        assert!(!before.contains_key(&8));
        assert!(!after.contains_key(&8));
        set_dialog_archived(&conn, 7, false).unwrap();
        assert_eq!(unread_unmuted(&conn).unwrap(), 6);
        mark_dialog_removed(&conn, 7).unwrap();
        // A delayed folder update cannot move a retained copy back to the inbox.
        set_dialog_archived(&conn, 7, false).unwrap();
        set_archived(&conn, 7, false).unwrap();
        assert!(load_removed(&conn).unwrap()[0].archived);
        assert_eq!(dialog_message_meta(&conn, &[7]).unwrap()[&7], (true, false));
        assert!(dialog_story_meta(&conn, &[7]).unwrap().is_empty());
    }

    #[test]
    fn storage_meta_filters_stories_and_resolves_expired_and_legacy_mutes() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let rows = [
            DialogRow {
                muted: true,
                ..dialog(7, "Legacy")
            },
            DialogRow {
                archived: true,
                muted: true,
                mute_until: 1,
                ..dialog(8, "Expired")
            },
            DialogRow {
                mute_until: unix_now() + 3600,
                ..dialog(9, "Timed")
            },
            DialogRow {
                muted: true,
                ..dialog(10, "Removed")
            },
        ];
        save_dialogs(&mut conn, 0, &rows, false).unwrap();
        mark_dialog_removed(&conn, 10).unwrap();
        let ids = [8, 99, 7, 9, 8, 10];
        let stories = dialog_story_meta(&conn, &ids).unwrap();
        let mut messages = dialog_message_meta(&conn, &ids).unwrap();
        assert_eq!(messages.remove(&10), Some((true, true)));
        assert_eq!(stories, messages);
        assert_eq!(stories.len(), 3);
        assert_eq!(stories[&7], (false, true));
        assert_eq!(stories[&8], (true, false));
        assert_eq!(stories[&9], (false, true));
        assert!(dialog_story_meta(&conn, &[]).unwrap().is_empty());
        assert!(dialog_message_meta(&conn, &[]).unwrap().is_empty());
    }

    #[test]
    fn storage_meta_reactions_forwards_and_topic_are_scoped_to_one_message() {
        for keep in [false, true] {
            let db = store::open(":memory:").unwrap();
            let mut conn = db.lock().unwrap();
            let other = MessageRow {
                peer_id: 8,
                ..message(1)
            };
            let rows = [message(1), message(2), other];
            save_messages(&mut conn, &rows).unwrap();
            let reactions = [Reaction {
                emoji: "👍".into(),
                count: 2,
                mine: true,
                recent: vec![ReactionPeer {
                    peer_id: 33,
                    date: 123,
                }],
            }];
            set_reactions(&conn, 7, 1, &reactions).unwrap();
            update_message_forwards(&conn, 7, 1, 5).unwrap();
            backfill_topic_id(&conn, 7, 1, 42).unwrap();
            backfill_topic_id(&conn, 7, 1, 43).unwrap();
            let updated = get_message(&conn, 7, 1).unwrap();
            assert_eq!(updated.reactions, reactions);
            assert_eq!((updated.forwards, updated.topic_id), (5, Some(42)));
            set_reactions(&conn, 7, 1, &[]).unwrap();
            update_message_forwards(&conn, 7, 1, 0).unwrap();
            let reset = get_message(&conn, 7, 1).unwrap();
            assert!(reset.reactions.is_empty());
            assert_eq!(reset.forwards, 0);
            delete_messages(&mut conn, keep, Some(7), &[1]).unwrap();
            let before = get_message(&conn, 7, 1);
            set_reactions(&conn, 7, 1, &reactions).unwrap();
            update_message_forwards(&conn, 7, 1, 9).unwrap();
            backfill_topic_id(&conn, 7, 1, 99).unwrap();
            let after = get_message(&conn, 7, 1);
            assert_eq!(after.as_ref().map(|row| row.deleted), keep.then_some(true));
            if let Some(retained) = after {
                assert_eq!(retained.deleted_at, before.unwrap().deleted_at);
                assert_eq!(retained.text, rows[0].text);
                assert_eq!(retained.topic_id, Some(42));
            }
            for row in &rows[1..] {
                assert_eq!(get_message(&conn, row.peer_id, row.id).as_ref(), Some(row));
            }
        }
    }

    #[test]
    fn storage_meta_preview_senders_match_live_and_cached_dialogs_after_reset() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let mut dialogs = [7, 8, 9, 10, 11, 12].map(|peer| DialogRow {
            last_reply_to_id: (peer != 12).then_some(1),
            last_outgoing: peer == 11,
            ..dialog(peer, "Reply")
        });
        save_dialogs(&mut conn, 0, &dialogs, false).unwrap();
        let targets = [7, 8, 9, 11].map(|peer| MessageRow {
            peer_id: peer,
            sender_id: Some(100 + peer),
            outgoing: peer == 9,
            ..message(1)
        });
        save_messages(&mut conn, &targets).unwrap();
        delete_messages(&mut conn, true, Some(8), &[1]).unwrap();
        let senders = |rows: &[DialogRow]| {
            rows.iter()
                .map(|row| row.last_reply_sender_id)
                .collect::<Vec<_>>()
        };
        let expected = [Some(107), Some(108), None, None, None, None];
        resolve_dialog_reply_senders(&conn, &mut dialogs).unwrap();
        assert_eq!(senders(&dialogs), expected);
        assert_eq!(senders(&load_dialogs(&conn).unwrap()), expected);
        dialogs[0].last_reply_to_id = None;
        dialogs[1].last_outgoing = true;
        resolve_dialog_reply_senders(&conn, &mut dialogs).unwrap();
        assert!(dialogs.iter().all(|row| row.last_reply_sender_id.is_none()));
    }

    #[test]
    fn storage_meta_clear_translations_is_idempotent_and_account_local() {
        let a = store::open(":memory:").unwrap();
        let b = store::open(":memory:").unwrap();
        let mut first = a.lock().unwrap();
        let second = b.lock().unwrap();
        save_messages(&mut first, &[message(1)]).unwrap();
        delete_messages(&mut first, true, Some(7), &[1]).unwrap();
        let saved = get_message(&first, 7, 1).unwrap();
        for conn in [&*first, &*second] {
            for (peer, lang) in [(7, "ru"), (7, "en"), (8, "ru")] {
                save_translation(conn, peer, 1, lang, "google", "cached", &[], 50).unwrap();
            }
        }
        assert_eq!(clear_translations_cache(&first).unwrap(), 3);
        assert_eq!(clear_translations_cache(&first).unwrap(), 0);
        assert!(
            cached_translation(&first, 7, 1, "ru", "google")
                .unwrap()
                .is_none()
        );
        assert_eq!(get_message(&first, 7, 1).unwrap(), saved);
        assert!(
            cached_translation(&second, 7, 1, "ru", "google")
                .unwrap()
                .is_some()
        );
        assert_eq!(clear_translations_cache(&second).unwrap(), 3);
    }

    #[test]
    fn storage_forget_chat_drops_unread_ids_with_the_subscription() {
        for via_outbox in [false, true] {
            let db = store::open(":memory:").unwrap();
            let mut conn = db.lock().unwrap();
            let channel = local_channel_fixture(&conn);
            let peer_id = channel.peer_id;
            let post = MessageRow {
                peer_id,
                ..message(20)
            };
            let partial = |c: &Connection| {
                save_local_channel_page_in_tx(
                    c,
                    peer_id,
                    None,
                    None,
                    std::slice::from_ref(&post),
                    false,
                )
                .unwrap()
            };
            assert_eq!(partial(&conn), 1);
            if via_outbox {
                clear_or_archive_chat_with_outbox(&mut conn, peer_id, false).unwrap();
            } else {
                forget_chat(&mut conn, peer_id).unwrap();
            }
            assert!(list_local_channels(&conn).unwrap().is_empty());
            upsert_local_channel(&conn, &channel).unwrap();
            assert_eq!(
                partial(&conn),
                1,
                "a new subscription must count its own posts"
            );
            assert_eq!(list_local_channels(&conn).unwrap()[0].unread_count, 1);
        }
    }

    #[test]
    fn delayed_local_read_keeps_posts_received_after_the_displayed_head() {
        for advance in [true, false] {
            let db = store::open(":memory:").unwrap();
            let conn = db.lock().unwrap();
            let channel = local_channel_fixture(&conn);
            let peer_id = channel.peer_id;
            let sync = |ids: &[i32]| {
                update_local_channel_sync_in_tx(&conn, peer_id, None, None, ids, "post", 110, advance)
                    .unwrap();
            };
            sync(&[11, 13]);
            let pending = list_local_channels(&conn).unwrap().pop().unwrap();
            assert_eq!(pending.read_through_id, 13);
            assert_eq!(pending.last_msg_id, if advance { 13 } else { 10 });
            sync(&[14, 17]);
            let read = |max_id| {
                mark_local_channel_read(&conn, peer_id, &pending.subscription_id, max_id).unwrap()
            };
            assert!(!read(0));
            assert_eq!(list_local_channels(&conn).unwrap()[0].unread_count, 4);
            for boundary in [pending.read_through_id, 11] {
                assert!(read(boundary));
                assert_eq!(list_local_channels(&conn).unwrap()[0].unread_count, 2);
                assert_eq!(tracked_ids_before(&conn, peer_id, None).unwrap(), vec![14, 17]);
            }
            assert!(read(17));
            assert_eq!(list_local_channels(&conn).unwrap()[0].unread_count, 0);
            assert!(tracked_ids_before(&conn, peer_id, None).unwrap().is_empty());
        }
    }

    #[test]
    fn delayed_local_channel_read_preserves_readded_subscription_unread_ids() {
        for legacy in [false, true] {
            let db = store::open(":memory:").unwrap();
            let conn = db.lock().unwrap();
            let channel = local_channel_fixture(&conn);
            let peer_id = channel.peer_id;
            if legacy {
                conn.execute("UPDATE local_channels SET subscription_id = X''", [])
                    .unwrap();
            }
            let post = || {
                update_local_channel_sync_in_tx(&conn, peer_id, None, None, &[11], "post", 110, true)
                    .unwrap();
                list_local_channels(&conn).unwrap().pop().unwrap()
            };
            let pending = post();
            assert_eq!(pending.subscription_id.is_empty(), legacy);
            assert!(remove_local_channel_subscription(&conn, peer_id, &pending.subscription_id).unwrap());
            upsert_local_channel(&conn, &channel).unwrap();
            let current = post();
            assert_eq!(pending.last_msg_id, current.last_msg_id);
            assert_ne!(pending.subscription_id, current.subscription_id);
            assert!(!mark_local_channel_read(&conn, peer_id, &pending.subscription_id, 11).unwrap());
            assert_eq!(list_local_channels(&conn).unwrap()[0].unread_count, 1);
            assert_eq!(tracked_ids_before(&conn, peer_id, None).unwrap(), vec![11]);
            assert!(mark_local_channel_read(&conn, peer_id, &current.subscription_id, 11).unwrap());
            assert_eq!(list_local_channels(&conn).unwrap()[0].unread_count, 0);
            assert!(tracked_ids_before(&conn, peer_id, None).unwrap().is_empty());
        }
    }

    #[test]
    fn local_channel_unread_read_and_unsubscribe_roll_back_on_failure() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        let channel = local_channel_fixture(&conn);
        let peer_id = channel.peer_id;
        update_local_channel_sync_in_tx(&conn, peer_id, None, None, &[11], "post", 110, true)
            .unwrap();
        conn.execute_batch(
            "CREATE TRIGGER block_read BEFORE DELETE ON local_channel_unread
             BEGIN SELECT RAISE(ABORT, 'rollback'); END;",
        )
        .unwrap();
        assert!(mark_local_channel_read(&conn, peer_id, &channel.subscription_id, 11).is_err());
        assert!(remove_local_channel_subscription(&conn, peer_id, &channel.subscription_id).is_err());
        assert_eq!(list_local_channels(&conn).unwrap()[0].unread_count, 1);
        assert_eq!(
            conn.query_row(
                "SELECT message_id FROM local_channel_unread WHERE peer_id = ?1",
                [peer_id],
                |r| r.get::<_, i32>(0),
            )
            .unwrap(),
            11
        );
    }

    #[test]
    fn local_channel_unread_deletion_keeps_only_counted_posts() {
        for save in [false, true] {
            let db = store::open(":memory:").unwrap();
            let conn = db.lock().unwrap();
            let channel = local_channel_fixture(&conn);
            let peer_id = channel.peer_id;
            let post = |id| MessageRow {
                peer_id,
                ..message(id)
            };
            let unread = || list_local_channels(&conn).unwrap()[0].unread_count;
            let page = |ids: &[i32], done| {
                let posts: Vec<_> = ids.iter().copied().map(post).collect();
                save_local_channel_page_in_tx(&conn, peer_id, None, None, &posts, done).unwrap()
            };
            let reconcile = |ids: &[i32]| {
                let current = list_local_channels(&conn).unwrap().pop().unwrap();
                let snapshot = local_channel_snapshot(&conn, &current).unwrap().unwrap();
                reconcile_local_channel_deleted_in_tx(
                    &conn,
                    peer_id,
                    1,
                    &snapshot,
                    &ids.iter().copied().collect(),
                    save,
                    300,
                )
                .unwrap()
            };
            assert_eq!(page(&[10, 16], false), 1);
            assert!(mark_local_channel_read(&conn, peer_id, &channel.subscription_id, 16).unwrap());
            assert_eq!(page(&[12, 14, 16], true), 2);
            assert_eq!(unread(), 2);
            // The newer post was read before the missing page arrived.
            assert_eq!(reconcile(&[10, 12, 14]), 1);
            assert_eq!(unread(), 2);
            assert_eq!(reconcile(&[10, 14]), 1);
            assert_eq!(unread(), 1);
            assert_eq!(reconcile(&[10, 14]), 0);
            assert_eq!(unread(), 1);
            apply_deletion_inner(&conn, save, Some(peer_id), &[14, 14]).unwrap();
            assert_eq!(unread(), 0);
            assert_eq!(
                list_local_channels(&conn).unwrap()[0].last_date,
                post(10).date
            );
            assert_eq!(page(&[17], true), 1);
            assert_eq!(reconcile(&[10]), 1);
            assert_eq!(unread(), 0);
        }
    }

    #[test]
    fn local_channel_unread_ids_survive_cache_eviction_and_clear_with_subscription() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        let channel = local_channel_fixture(&conn);
        let peer_id = channel.peer_id;
        let post = MessageRow {
            peer_id,
            ..message(20)
        };
        let partial = || {
            save_local_channel_page_in_tx(
                &conn,
                peer_id,
                None,
                None,
                std::slice::from_ref(&post),
                false,
            )
            .unwrap()
        };
        assert_eq!(partial(), 1);
        conn.execute("DELETE FROM messages WHERE peer_id = ?1", [peer_id])
            .unwrap();
        assert_eq!(partial(), 0, "same unread ID after a cache miss");
        assert_eq!(list_local_channels(&conn).unwrap()[0].unread_count, 1);
        assert!(remove_local_channel_subscription(&conn, peer_id, &channel.subscription_id).unwrap());
        upsert_local_channel(&conn, &channel).unwrap();
        conn.execute("DELETE FROM messages WHERE peer_id = ?1", [peer_id])
            .unwrap();
        assert_eq!(partial(), 1, "a new subscription has its own counters");
    }

    #[test]
    fn local_channel_refresh_spares_posts_that_arrive_inside_snapshot_gaps() {
        for save in [false, true] {
            let db = store::open(":memory:").unwrap();
            let conn = db.lock().unwrap();
            let peer_id = CHANNEL_ID_CEILING - 12;
            let channel = LocalChannelRow {
                peer_id,
                access_hash: 9,
                username: "posts".into(),
                title: "Posts".into(),
                photo_id: None,
                last_msg_id: 11,
                unread_count: 0,
                last_text: "11".into(),
                last_date: 300,
                added_at: 1,
                subscription_id: String::new(),
                read_through_id: 11,
            };
            upsert_local_channel(&conn, &channel).unwrap();
            let post = |id| MessageRow {
                peer_id,
                ..message(id)
            };
            save_messages_inner(&conn, &[post(9), post(11)]).unwrap();
            let snapshot = local_channel_snapshot(&conn, &channel).unwrap().unwrap();
            save_messages_inner(&conn, &[post(10), post(12)]).unwrap();
            let present = [9].into_iter().collect();
            let changed = reconcile_local_channel_deleted_in_tx(
                &conn, peer_id, 9, &snapshot, &present, save, 123,
            )
            .unwrap();
            assert_eq!(changed, 1);
            for id in [9, 10, 12] {
                assert!(!get_message(&conn, peer_id, id).unwrap().deleted);
            }
            assert_eq!(
                get_message(&conn, peer_id, 11).map(|m| m.deleted),
                save.then_some(true)
            );
        }
    }

    #[test]
    fn search_dialogs_preserves_position_limit_unicode_and_reply_metadata() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let titles = ["Архив", "ΕΛΛΆΔΑ ✦", "Άλφα", "Ελλάδα ✦", "✦ заметки"];
        let mut dialogs: Vec<_> = titles
            .iter()
            .enumerate()
            .map(|(i, title)| dialog((30 - i) as i64, title))
            .collect();
        dialogs[1].last_reply_to_id = Some(4);
        dialogs[3].archived = true;
        save_dialogs(&mut conn, 0, &dialogs, false).unwrap();
        save_messages(
            &mut conn,
            &[MessageRow {
                peer_id: 29,
                sender_id: Some(44),
                outgoing: false,
                ..message(4)
            }],
        )
        .unwrap();
        let hits = search_dialogs(&conn, " ελλάδα ", 50).unwrap();
        assert_eq!(hits.iter().map(|r| r.id).collect::<Vec<_>>(), [29, 27]);
        assert_eq!(hits[0].last_reply_sender_id, Some(44));
        assert!(hits[1].archived);
        let one = search_dialogs(&conn, "✦", 1).unwrap();
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].id, 29);
        assert!(search_dialogs(&conn, "???", 10).unwrap().is_empty());
    }

    #[test]
    fn search_dialogs_preserves_order_across_gaps_and_stops_at_the_requested_limit() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let dialogs: Vec<_> = (1..=75)
            .map(|id| {
                dialog(
                    id,
                    if id % 3 == 0 {
                        "ΟΜΆΔΑ ✓"
                    } else {
                        "skip"
                    },
                )
            })
            .collect();
        save_dialogs(&mut conn, 0, &dialogs, false).unwrap();
        conn.execute("DELETE FROM dialogs WHERE peer_id IN (8, 12, 18, 62)", [])
            .unwrap();
        for limit in [0, 1, 5, 6, 7, 10, 40, 600] {
            let ids = search_dialogs(&conn, "ομάδα", limit)
                .unwrap()
                .into_iter()
                .map(|hit| hit.id)
                .collect::<Vec<_>>();
            let expected = (1..=75)
                .filter(|id| id % 3 == 0 && ![12, 18].contains(id))
                .take(limit.clamp(1, 500))
                .collect::<Vec<_>>();
            assert_eq!(ids, expected);
        }
    }

    #[test]
    fn search_dialogs_matches_cyrillic_case_insensitively_beyond_page_one() {
        let mut conn = Connection::open_in_memory().unwrap();
        store::ensure_migrated(&mut conn).unwrap();
        let mut rows = Vec::new();
        for i in 1..=260 {
            rows.push(dialog(
                i,
                if i == 258 {
                    "Алексей Смирнов"
                } else {
                    "Chat"
                },
            ));
        }
        save_dialogs(&mut conn, 0, &rows, true).unwrap();

        let hits = search_dialogs(&conn, "алексей", 50).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, 258);
        assert!(search_dialogs(&conn, "   ", 50).unwrap().is_empty());
    }

    #[test]
    fn message_media_cache_album_ids_use_only_the_requested_peers_group() {
        let mut conn = Connection::open_in_memory().unwrap();
        store::ensure_migrated(&mut conn).unwrap();
        let grouped = |id, peer_id| MessageRow {
            id,
            peer_id,
            grouped_id: Some("18446744073709551614".to_owned()),
            ..message(id)
        };
        save_messages(
            &mut conn,
            &[grouped(5, 7), grouped(6, 7), grouped(8, 9), message(10)],
        )
        .unwrap();

        assert_eq!(album_media_cache_ids(&conn, 7, 6).unwrap(), vec![5, 6]);
        assert_eq!(album_media_cache_ids(&conn, 7, 10).unwrap(), vec![10]);
        assert_eq!(album_media_cache_ids(&conn, 7, 11).unwrap(), vec![11]);
    }

    #[test]
    fn export_policy_persists_known_flags_without_approving_unknown_messages() {
        let mut conn = Connection::open_in_memory().unwrap();
        store::ensure_migrated(&mut conn).unwrap();
        let row = message(1);
        save_messages(&mut conn, std::slice::from_ref(&row)).unwrap();
        set_peer_export_policy(&conn, row.peer_id, false).unwrap();
        assert_eq!(
            export_policy(&conn, row.peer_id, row.id).unwrap(),
            (Some(false), None)
        );

        set_message_export_policy(&conn, row.peer_id, row.id, true).unwrap();
        save_messages(&mut conn, std::slice::from_ref(&row)).unwrap();
        assert_eq!(
            export_policy(&conn, row.peer_id, row.id).unwrap(),
            (Some(false), Some(true))
        );
        assert_eq!(
            get_message_checked(&conn, row.peer_id, row.id)
                .unwrap()
                .unwrap()
                .export_protected,
            Some(true)
        );
        assert_eq!(
            export_policy(&conn, row.peer_id + 1, row.id).unwrap(),
            (None, None)
        );

        forget_chat(&mut conn, row.peer_id).unwrap();
        assert_eq!(
            export_policy(&conn, row.peer_id, row.id).unwrap(),
            (None, None)
        );
    }

    fn ids(rows: &[MessageRow]) -> Vec<i32> {
        rows.iter().map(|row| row.id).collect()
    }

    #[test]
    fn dialog_pages_keep_server_order() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();

        save_dialogs(&mut conn, 0, &[dialog(1, "a"), dialog(2, "b")], false).unwrap();
        save_dialogs(&mut conn, 2, &[dialog(3, "c")], false).unwrap();
        let titles = |conn: &Connection| -> Vec<String> {
            load_dialogs(conn)
                .unwrap()
                .into_iter()
                .map(|d| d.title)
                .collect()
        };
        assert_eq!(titles(&conn), ["a", "b", "c"]);

        // A dialog seen again on a later page moves instead of duplicating.
        save_dialogs(&mut conn, 3, &[dialog(1, "a")], false).unwrap();
        assert_eq!(titles(&conn), ["b", "c", "a"]);

        clear_unread(&conn, 2).unwrap();
        assert_eq!(load_dialogs(&conn).unwrap()[0].unread, 0);

        // A first page replaces everything.
        save_dialogs(&mut conn, 0, &[dialog(9, "z")], false).unwrap();
        assert_eq!(titles(&conn), ["z"]);
    }

    #[test]
    fn full_resync_keeps_removed_chats_when_caching() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(1, "a"), dialog(2, "b")], false).unwrap();

        // The user deletes chat 2 on the server; chat caching flags the row.
        mark_dialog_removed(&conn, 2).unwrap();

        // Full resync with caching on, empty page: the server says BOTH chats
        // are gone — both stay, chat 2 already flagged, chat 1 newly removed.
        save_dialogs(&mut conn, 0, &[], true).unwrap();
        let rows = load_dialogs(&conn).unwrap();
        assert_eq!(rows.len(), 2, "vanished chats must survive the resync");
        let removed_of = |conn: &Connection, id: i64| -> i64 {
            conn.query_row(
                "SELECT removed FROM dialogs WHERE peer_id = ?1",
                [id],
                |row| row.get(0),
            )
            .unwrap()
        };
        assert_eq!(removed_of(&conn, 1), 1, "a chat the server dropped is kept");
        assert_eq!(
            removed_of(&conn, 2),
            1,
            "the previously flagged row keeps its flag"
        );
        assert!(rows.iter().find(|row| row.id == 2).unwrap().archived);

        // Finalize settles the survivors: archived, quiet, behind the live list.
        finalize_removed_positions(&mut conn, 0).unwrap();
        let rows = load_dialogs(&conn).unwrap();
        assert!(rows.iter().all(|row| row.archived && row.unread == 0));

        // A chat the server returned again is live: the flag resets.
        save_dialogs(&mut conn, 0, &[dialog(2, "b")], true).unwrap();
        assert_eq!(
            removed_of(&conn, 2),
            0,
            "a dialog back from the server is live again"
        );
        assert_eq!(
            removed_of(&conn, 1),
            1,
            "the still-vanished chat stays kept"
        );

        // Caching off: the same resync purges everything like before.
        save_dialogs(&mut conn, 0, &[], false).unwrap();
        assert!(load_dialogs(&conn).unwrap().is_empty());
    }

    #[test]
    fn vanished_chat_keeps_its_data() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let chat = DialogRow {
            last_text: "important history".into(),
            unread: 4,
            ..dialog(7, "keep me")
        };
        save_dialogs(&mut conn, 0, &[chat], false).unwrap();

        // Deleted on another device: the full resync simply lacks the chat.
        save_dialogs(&mut conn, 0, &[], true).unwrap();
        finalize_removed_positions(&mut conn, 0).unwrap();
        let rows = load_dialogs(&conn).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].title, "keep me");
        assert_eq!(rows[0].last_text, "important history");
        assert_eq!(
            rows[0].unread, 0,
            "a kept removed chat stops counting unread"
        );
        assert!(rows[0].archived);
    }

    #[test]
    fn interrupted_resync_self_heals() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(1, "a"), dialog(2, "b")], false).unwrap();

        // A resync that stored its first page but never reached `done`:
        // the returned chat is live again, the not-yet-returned one stays
        // provisionally removed and parked.
        save_dialogs(&mut conn, 0, &[dialog(1, "a")], true).unwrap();
        let removed_of = |conn: &Connection, id: i64| -> i64 {
            conn.query_row(
                "SELECT removed FROM dialogs WHERE peer_id = ?1",
                [id],
                |row| row.get(0),
            )
            .unwrap()
        };
        assert_eq!(
            removed_of(&conn, 1),
            0,
            "a returned chat is live immediately"
        );
        assert_eq!(
            removed_of(&conn, 2),
            1,
            "provisional mark while the resync is in flight"
        );

        // The next complete resync returns both chats: both are live again.
        save_dialogs(&mut conn, 0, &[dialog(1, "a"), dialog(2, "b")], true).unwrap();
        finalize_removed_positions(&mut conn, 2).unwrap();
        let rows = load_dialogs(&conn).unwrap();
        assert_eq!(rows.len(), 2);
        assert!(
            rows.iter().all(|row| !row.archived),
            "no chat stays provisionally removed"
        );
        let titles: Vec<&str> = rows.iter().map(|row| row.title.as_str()).collect();
        assert_eq!(titles, ["a", "b"]);
    }

    #[test]
    fn live_pages_do_not_replace_removed_rows() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        // Seeded with the removed chat in the middle: its position is one
        // the live page below writes to — the exact spot where an INSERT OR
        // REPLACE collision silently deleted the cached row.
        save_dialogs(
            &mut conn,
            0,
            &[dialog(1, "a"), dialog(3, "c"), dialog(2, "b")],
            false,
        )
        .unwrap();
        mark_dialog_removed(&conn, 3).unwrap();

        // Full resync, caching on: a and b are live again; b lands exactly
        // on the position the removed chat used to occupy.
        save_dialogs(&mut conn, 0, &[dialog(1, "a"), dialog(2, "b")], true).unwrap();

        let position = |conn: &Connection, peer_id: i64| -> rusqlite::Result<(i64, i64)> {
            conn.query_row(
                "SELECT position, removed FROM dialogs WHERE peer_id = ?1",
                [peer_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
        };
        // The removed chat survives, parked out of the live pages' way (the
        // exact reserved slot depends on how many rows were parked together).
        let (parked_at, still_removed) = position(&conn, 3).unwrap();
        assert!(parked_at >= REMOVED_POSITION_BASE);
        assert_eq!(still_removed, 1);
        // Both live rows sit at their dense positions.
        assert_eq!(position(&conn, 1).unwrap(), (0, 0));
        assert_eq!(position(&conn, 2).unwrap(), (1, 0));

        // When the resync reaches its last page, the removed row takes its
        // place behind the live ones.
        finalize_removed_positions(&mut conn, 2).unwrap();
        assert_eq!(position(&conn, 3).unwrap(), (2, 1));
        let titles: Vec<String> = load_dialogs(&conn)
            .unwrap()
            .into_iter()
            .map(|d| d.title)
            .collect();
        assert_eq!(titles, ["a", "b", "c"]);
    }

    #[test]
    fn history_is_paged_newest_first() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let rows: Vec<_> = (1..=10).map(message).collect();
        save_messages(&mut conn, &rows).unwrap();

        let page = load_messages(&conn, 7, None, 4).unwrap();
        assert_eq!(ids(&page), [10, 9, 8, 7]);
        assert_eq!(page[0], message(10));
        assert_eq!(
            ids(&load_messages(&conn, 7, Some(7), 4).unwrap()),
            [6, 5, 4, 3]
        );
        assert!(load_messages(&conn, 8, None, 4).unwrap().is_empty());
    }

    #[test]
    fn remote_deletions_respect_the_two_id_spaces() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let channel = -1_000_000_000_123;
        let in_chat = |peer_id: i64, id: i32| MessageRow {
            peer_id,
            ..message(id)
        };
        save_messages(
            &mut conn,
            &[
                in_chat(7, 5),
                in_chat(8, 6),
                in_chat(channel, 5),
                in_chat(channel, 6),
            ],
        )
        .unwrap();

        // No chat given: only non-channel messages with that ID go.
        delete_messages(&mut conn, false, None, &[5]).unwrap();
        assert!(load_messages(&conn, 7, None, 9).unwrap().is_empty());
        assert_eq!(ids(&load_messages(&conn, 8, None, 9).unwrap()), [6]);
        assert_eq!(
            ids(&load_messages(&conn, channel, None, 9).unwrap()),
            [6, 5]
        );

        // Channel given: only that channel is touched.
        delete_messages(&mut conn, false, Some(channel), &[6]).unwrap();
        assert_eq!(ids(&load_messages(&conn, channel, None, 9).unwrap()), [5]);
        assert_eq!(ids(&load_messages(&conn, 8, None, 9).unwrap()), [6]);
    }

    #[test]
    fn unread_unmuted_sums_only_the_ringing_chats() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();

        // Empty database: no dialogs, no unread.
        assert_eq!(unread_unmuted(&conn).unwrap(), 0);

        // One ringing chat (2), one muted (5, ignored), one read (0), one
        // archived (7, ignored — the frontend's sum skips the archive too).
        save_dialogs(
            &mut conn,
            0,
            &[
                DialogRow {
                    unread: 2,
                    muted: false,
                    ..dialog(1, "a")
                },
                DialogRow {
                    unread: 5,
                    muted: true,
                    ..dialog(2, "b")
                },
                DialogRow {
                    unread: 0,
                    muted: false,
                    ..dialog(3, "c")
                },
                DialogRow {
                    unread: 7,
                    archived: true,
                    ..dialog(4, "d")
                },
            ],
            false,
        )
        .unwrap();
        assert_eq!(unread_unmuted(&conn).unwrap(), 2);

        // A muted chat going unmuted joins the sum.
        set_muted(&conn, 2, false).unwrap();
        assert_eq!(unread_unmuted(&conn).unwrap(), 7);

        // An archived chat coming back to the main list joins too.
        set_archived(&conn, 4, false).unwrap();
        assert_eq!(unread_unmuted(&conn).unwrap(), 14);
    }

    #[test]
    fn muted_and_title_reads_both_columns_in_one_query() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();

        // Unknown peer: no row at all, neither flag nor title.
        assert_eq!(muted_and_title(&conn, 42), (None, None));

        save_dialogs(&mut conn, 0, &[dialog(1, "Ann")], false).unwrap();
        assert_eq!(muted_and_title(&conn, 1), (Some(false), Some("Ann".into())));

        set_muted(&conn, 1, true).unwrap();
        assert_eq!(muted_and_title(&conn, 1), (Some(true), Some("Ann".into())));

        // Saved Messages carries an empty title; that is no title, exactly
        // like `dialog_title` filters it.
        save_dialogs(&mut conn, 0, &[dialog(2, "")], false).unwrap();
        assert_eq!(muted_and_title(&conn, 2), (Some(false), None));
    }

    #[test]
    fn manual_unread_mark_persists_both_directions() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(
            &mut conn,
            0,
            &[
                dialog(1, "a"),
                DialogRow {
                    unread: 0,
                    ..dialog(2, "b")
                },
            ],
            false,
        )
        .unwrap();

        // Marking an empty chat unread counts one; a busy chat keeps its count.
        mark_dialog_unread(&conn, 2, true).unwrap();
        mark_dialog_unread(&conn, 1, true).unwrap();
        let rows = load_dialogs(&conn).unwrap();
        assert_eq!(rows.iter().find(|row| row.id == 2).unwrap().unread, 1);
        assert_eq!(rows.iter().find(|row| row.id == 1).unwrap().unread, 3);

        // Unmarking clears.
        mark_dialog_unread(&conn, 1, false).unwrap();
        assert_eq!(
            load_dialogs(&conn)
                .unwrap()
                .iter()
                .find(|row| row.id == 1)
                .unwrap()
                .unread,
            0
        );

        // An explicit unread mark outranks ghost suppression: without this the
        // next page pass would zero the badge again.
        set_ghost_read(&conn, 1, true).unwrap();
        mark_dialog_unread(&conn, 1, true).unwrap();
        let ghost_rows: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM ghost_read_peers WHERE peer_id = 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            ghost_rows, 0,
            "an explicit unread mark clears the ghost marker"
        );
        // A page snapshot with a remaining count must survive: only the ghost
        // pass could have zeroed it, and that pass no longer applies.
        save_dialogs(
            &mut conn,
            0,
            &[DialogRow {
                unread: 2,
                ..dialog(1, "a")
            }],
            true,
        )
        .unwrap();
        assert_eq!(
            load_dialogs(&conn)
                .unwrap()
                .iter()
                .find(|row| row.id == 1)
                .unwrap()
                .unread,
            2
        );
    }

    /// Both orders must produce a retained copy, never a live message.
    #[test]
    fn batch_replay_order_preserves_anti_delete() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();

        let tx = conn.transaction().unwrap();
        save_messages_inner(&tx, &[message(1)]).unwrap();
        mark_messages_deleted_inner(&tx, None, &[1]).unwrap();
        tx.commit().unwrap();
        assert!(load_messages(&conn, 7, None, 1).unwrap()[0].deleted);

        let tx = conn.transaction().unwrap();
        mark_messages_deleted_inner(&tx, None, &[2]).unwrap();
        save_messages_inner(&tx, &[message(2)]).unwrap();
        tx.commit().unwrap();
        assert!(get_message(&conn, 7, 2).unwrap().deleted);
    }

    #[test]
    fn retained_marker_wins_conflicting_hard_tombstone() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let now = unix_now();
        for id in [12, 13] {
            conn.execute(
                "INSERT INTO message_tombstones (peer_id, message_id, deleted_at, keep_locally)
                 VALUES (0, ?1, ?2, 0)",
                params![id, now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO message_tombstones (peer_id, message_id, deleted_at, keep_locally)
                 VALUES (7, ?1, ?2, 1)",
                params![id, now],
            )
            .unwrap();
        }

        assert_eq!(
            deletion_choices(&conn, Some(7), &[12]).unwrap().get(&12),
            Some(&true)
        );
        save_messages_inner(&conn, &[message(12)]).unwrap();
        assert!(get_message(&conn, 7, 12).unwrap().deleted);

        let page = sync_history_page(&mut conn, false, 7, None, 10, &[message(13)]).unwrap();
        assert!(page.iter().any(|row| row.id == 13 && row.deleted));
        assert!(get_message(&conn, 7, 13).unwrap().deleted);
    }

    #[test]
    fn uncached_deletion_respects_scope_late_history_and_replay() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let channel = CHANNEL_ID_CEILING - 15;
        mark_messages_deleted(&mut conn, Some(7), &[8]).unwrap();
        mark_messages_deleted(&mut conn, None, &[9]).unwrap();
        mark_messages_deleted(&mut conn, Some(channel), &[10]).unwrap();
        delete_messages(&mut conn, false, None, &[8]).unwrap();
        assert_eq!(
            deletion_choices(&conn, None, &[8, 9]).unwrap().get(&8),
            Some(&true)
        );
        let page = sync_history_page(
            &mut conn,
            false,
            7,
            None,
            10,
            &[message(10), message(9), message(8)],
        )
        .unwrap();
        assert_eq!(page.len(), 3);
        assert!(!page[0].deleted);
        assert!(
            page[1..]
                .iter()
                .all(|m| m.deleted && m.deleted_at.is_some())
        );
        let incoming = [8, 9, 10].map(|id| MessageRow {
            peer_id: channel,
            ..message(id)
        });
        let outcome = save_messages_live_inner(&conn, &incoming).unwrap();
        assert_eq!(outcome.accepted.len(), 2);
        assert!(outcome.rejected.contains(&(channel, 10)));
        assert!(get_message(&conn, channel, 10).unwrap().deleted);
        mark_messages_deleted(&mut conn, None, &[11]).unwrap();
        save_messages_inner(
            &conn,
            &[MessageRow {
                ephemeral: true,
                ..message(11)
            }],
        )
        .unwrap();
        assert!(get_message(&conn, 7, 11).is_none());
    }

    #[test]
    fn stale_deletion_markers_expire_after_seven_days() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let old = unix_now().saturating_sub(7 * 86_400 + 1);
        conn.execute(
            "INSERT INTO message_tombstones (peer_id, message_id, deleted_at, keep_locally)
             VALUES (7, 20, ?1, 0), (7, 21, ?1, 1)",
            [old],
        )
        .unwrap();

        // Expiration and history ingestion happen in the same page sync.
        let page =
            sync_history_page(&mut conn, false, 7, None, 10, &[message(20), message(21)]).unwrap();
        assert!(page.iter().any(|row| row.id == 20));
        assert!(page.iter().any(|row| row.id == 21));
        assert!(!get_message(&conn, 7, 20).unwrap().deleted);
        assert!(!get_message(&conn, 7, 21).unwrap().deleted);
    }

    #[test]
    fn ghost_read_badges_survive_a_server_resync() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(1, "a"), dialog(2, "b")], false).unwrap();

        // The user ghost-reads chat 2: locally read, the server unaware.
        clear_unread(&conn, 2).unwrap();
        set_ghost_read(&conn, 2, true).unwrap();

        // The server still reports unread; the local zero must win — with
        // chat caching both off and on.
        let server_page = [
            dialog(1, "a"),
            DialogRow {
                unread: 5,
                ..dialog(2, "b")
            },
        ];
        save_dialogs(&mut conn, 0, &server_page, false).unwrap();
        let rows = load_dialogs(&conn).unwrap();
        let two = rows.iter().find(|row| row.id == 2).unwrap();
        assert_eq!(two.unread, 0, "the ghost-read badge stays cleared");
        let flagged: i64 = conn
            .query_row(
                "SELECT ghost_read FROM dialogs WHERE peer_id = 2",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(flagged, 1, "the marker survives the resync");
        assert_eq!(rows.iter().find(|row| row.id == 1).unwrap().unread, 3);
        save_dialogs(&mut conn, 0, &server_page, true).unwrap();
        assert_eq!(
            load_dialogs(&conn)
                .unwrap()
                .iter()
                .find(|row| row.id == 2)
                .unwrap()
                .unread,
            0,
            "preservation also holds with chat caching on"
        );

        // An incremental page (start > 0) recreates the row via OR REPLACE
        // too — the marker must survive it, not only full resyncs.
        save_dialogs(
            &mut conn,
            5,
            &[DialogRow {
                unread: 9,
                ..dialog(2, "b")
            }],
            false,
        )
        .unwrap();
        assert_eq!(
            load_dialogs(&conn)
                .unwrap()
                .iter()
                .find(|row| row.id == 2)
                .unwrap()
                .unread,
            0,
            "incremental pages keep the ghost-read zero"
        );

        // A real read receipt clears the marker: server values apply again.
        set_ghost_read(&conn, 2, false).unwrap();
        save_dialogs(&mut conn, 0, &server_page, false).unwrap();
        assert_eq!(
            load_dialogs(&conn)
                .unwrap()
                .iter()
                .find(|row| row.id == 2)
                .unwrap()
                .unread,
            5
        );
    }

    #[test]
    fn read_receipt_preserves_uncached_ghost_but_skips_new_dialogs() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        assert!(clear_unread_if_rev(&conn, 1, None, true).unwrap());
        save_dialogs(&mut conn, 0, &[dialog(1, "a"), dialog(2, "b")], false).unwrap();
        assert!(!clear_unread_if_rev(&conn, 2, None, true).unwrap());
        let rows = load_dialogs(&conn).unwrap();
        assert_eq!(rows.iter().find(|r| r.id == 1).unwrap().unread, 0);
        assert_eq!(rows.iter().find(|r| r.id == 2).unwrap().unread, 3);
        clear_unread(&conn, 2).unwrap();
        mark_dialog_unread(&conn, 2, true).unwrap();
        assert!(!clear_unread_if_rev(&conn, 2, None, true).unwrap());
        let mark: bool = conn
            .query_row(
                "SELECT unread_mark FROM dialogs WHERE peer_id = 2",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(mark);
    }

    #[test]
    fn read_receipt_only_clears_the_observed_revision() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(1, "a")], false).unwrap();
        let (_, before) = dialog_read_snapshot(&conn, 1).unwrap();
        bump_unread(&conn, 1, 1).unwrap();
        assert!(!clear_unread_if_rev(&conn, 1, before, true).unwrap());
        assert_eq!(load_dialogs(&conn).unwrap()[0].unread, 4);
        let (_, current) = dialog_read_snapshot(&conn, 1).unwrap();
        let tx = conn.transaction().unwrap();
        assert!(clear_unread_if_rev(&tx, 1, current, true).unwrap());
        assert_eq!(load_dialogs(&tx).unwrap()[0].unread, 0);
        tx.rollback().unwrap();
        assert_eq!(load_dialogs(&conn).unwrap()[0].unread, 4);
        assert!(clear_unread_if_rev(&conn, 1, current, true).unwrap());
        assert!(!clear_unread_if_rev(&conn, 1, current, false).unwrap());
        let ghosts: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM ghost_read_peers WHERE peer_id = 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(ghosts, 1);
    }

    #[test]
    fn read_receipt_rolls_back_if_ghost_marker_fails() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(1, "a")], false).unwrap();
        let snapshot = dialog_read_snapshot(&conn, 1).unwrap();
        conn.execute_batch(
            "CREATE TRIGGER fail_ghost BEFORE INSERT ON ghost_read_peers
             BEGIN SELECT RAISE(ABORT, 'fixture'); END;",
        )
        .unwrap();
        assert!(clear_unread_if_rev(&conn, 1, snapshot.1, true).is_err());
        assert_eq!(dialog_read_snapshot(&conn, 1).unwrap(), snapshot);
        assert_eq!(load_dialogs(&conn).unwrap()[0].unread, 3);
    }

    #[test]
    fn unread_counters_follow_messages_and_cross_device_reads() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(1, "a")], false).unwrap();

        bump_unread(&conn, 1, 1).unwrap();
        assert_eq!(load_dialogs(&conn).unwrap()[0].unread, 4);
        bump_unread(&conn, 1, -10).unwrap();
        assert_eq!(load_dialogs(&conn).unwrap()[0].unread, 0, "clamped at zero");

        // A new message ends the ghost-read state: genuinely unread again.
        set_ghost_read(&conn, 1, true).unwrap();
        bump_unread(&conn, 1, 1).unwrap();
        let flagged: i64 = conn
            .query_row(
                "SELECT ghost_read FROM dialogs WHERE peer_id = 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(flagged, 0);
        assert_eq!(load_dialogs(&conn).unwrap()[0].unread, 1);

        // An uncached chat is a no-op, not an error.
        bump_unread(&conn, 99, 1).unwrap();

        // A cross-device read zeroes both the counter and the marker.
        set_ghost_read(&conn, 1, true).unwrap();
        // A partial cross-device read keeps the server's remaining count.
        note_read_inbox(&conn, 1, 3).unwrap();
        assert_eq!(load_dialogs(&conn).unwrap()[0].unread, 3);
        // The server read ends ghost suppression even with a remainder: the
        // next dialog page must not zero the badge again.
        let ghost_rows: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM ghost_read_peers WHERE peer_id = 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(ghost_rows, 0, "a server read ends the ghost suppression");
        save_dialogs(&mut conn, 0, &[dialog(1, "a")], true).unwrap();
        assert_eq!(
            load_dialogs(&conn).unwrap()[0].unread,
            3,
            "a page pass must keep the server's remaining count"
        );
        note_read_inbox(&conn, 1, 0).unwrap();
        assert_eq!(load_dialogs(&conn).unwrap()[0].unread, 0);
        let flagged: i64 = conn
            .query_row(
                "SELECT ghost_read FROM dialogs WHERE peer_id = 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(flagged, 0);
    }

    #[test]
    fn load_removed_returns_only_kept_chats_in_order() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(
            &mut conn,
            0,
            &[dialog(1, "a"), dialog(2, "b"), dialog(3, "c")],
            false,
        )
        .unwrap();
        mark_dialog_removed(&conn, 3).unwrap();
        mark_dialog_removed(&conn, 1).unwrap();
        finalize_removed_positions(&mut conn, 1).unwrap();

        let kept = load_removed(&conn).unwrap();
        let titles: Vec<&str> = kept.iter().map(|row| row.title.as_str()).collect();
        assert_eq!(titles, ["a", "c"], "kept chats in their settled tail order");
        assert!(kept.iter().all(|row| row.presence.is_none()));
        // The live chat is not among them.
        assert!(!kept.iter().any(|row| row.id == 2));
    }

    #[test]
    fn spy_receipts_and_last_seen_roundtrip() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();

        // Receipts log newest-first and stay per-peer.
        log_read_receipt(&conn, 7, 10, 100).unwrap();
        log_read_receipt(&conn, 7, 20, 200).unwrap();
        log_read_receipt(&conn, 8, 5, 150).unwrap();
        let mine = read_receipts(&conn, 7, 10).unwrap();
        assert_eq!(mine.len(), 2);
        assert_eq!((mine[0].max_id, mine[0].at), (20, 200));
        assert_eq!(read_receipts(&conn, 8, 10).unwrap().len(), 1);
        assert!(read_receipts(&conn, 9, 10).unwrap().is_empty());

        // The per-peer cap keeps the history bounded.
        for i in 0..600 {
            log_read_receipt(&conn, 7, i, 1000 + i).unwrap();
        }
        assert_eq!(read_receipts(&conn, 7, 1000).unwrap().len(), 500);

        // Last seen upserts per peer.
        assert!(last_seen(&conn, 7).is_none());
        note_last_seen(&conn, 7, "offline", 500).unwrap();
        note_last_seen(&conn, 7, "online", 900).unwrap();
        let seen = last_seen(&conn, 7).unwrap();
        assert_eq!((seen.kind.as_str(), seen.at), ("online", 900));
    }

    #[test]
    fn fuzzy_last_seen_keeps_the_precise_timestamp() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        note_last_seen(&conn, 7, "offline", 500).unwrap();
        // A hidden/fuzzy status (at=0) must not erase the precise moment.
        note_last_seen(&conn, 7, "recently", 0).unwrap();
        let seen = last_seen(&conn, 7).unwrap();
        assert_eq!(seen.kind, "recently");
        assert_eq!(seen.at, 500);
        // A newer precise status wins.
        note_last_seen(&conn, 7, "offline", 900).unwrap();
        assert_eq!(last_seen(&conn, 7).unwrap().at, 900);
    }

    #[test]
    fn approximate_user_activity_picks_freshest_timestamp() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let uid = 42;

        // Empty DB -> None.
        assert!(approximate_user_activity(&conn, uid).unwrap().is_none());

        // Fuzzy last_seen (at=0) is ignored.
        note_last_seen(&conn, uid, "recently", 0).unwrap();
        assert!(approximate_user_activity(&conn, uid).unwrap().is_none());

        // A group message from uid.
        let mut grp = dialog(-100, "Dev Chat");
        grp.kind = "group".into();
        save_dialogs(&mut conn, 0, &[grp], false).unwrap();
        let mut msg = message(1);
        msg.peer_id = -100;
        msg.sender_id = Some(uid);
        msg.date = 1000;
        msg.topic_id = Some(21);
        save_messages(&mut conn, &[msg]).unwrap();

        let act = approximate_user_activity(&conn, uid).unwrap().unwrap();
        assert_eq!(act.at, 1000);
        assert_eq!(act.source, "group");
        assert_eq!(act.chat_title.as_deref(), Some("Dev Chat"));
        assert_eq!((act.peer_id, act.message_id, act.topic_id), (Some(-100), Some(1), Some(21)));
        assert_eq!(act.peer_kind.as_deref(), Some("group"));

        // Newer read receipt wins.
        log_read_receipt(&conn, uid, 5, 1500).unwrap();
        let act = approximate_user_activity(&conn, uid).unwrap().unwrap();
        assert_eq!(act.at, 1500);
        assert_eq!(act.source, "read");
        assert_eq!(act.chat_title, None);

        // Newer last_seen wins.
        note_last_seen(&conn, uid, "offline", 2000).unwrap();
        let act = approximate_user_activity(&conn, uid).unwrap().unwrap();
        assert_eq!(act.at, 2000);
        assert_eq!(act.source, "online");
        assert_eq!(act.chat_title, None);
        let action = approximate_user_action(&conn, uid).unwrap().unwrap();
        assert_eq!((action.at, action.source.as_str(), action.peer_id), (1500, "read", Some(uid)));
        assert_eq!(action.peer_kind.as_deref(), Some("user"));

        // Even newer group message wins again.
        let mut msg2 = message(2);
        msg2.peer_id = -100;
        msg2.sender_id = Some(uid);
        msg2.date = 2500;
        save_messages(&mut conn, &[msg2]).unwrap();
        let act = approximate_user_activity(&conn, uid).unwrap().unwrap();
        assert_eq!(act.at, 2500);
        assert_eq!(act.source, "group");
        assert_eq!(act.chat_title.as_deref(), Some("Dev Chat"));
    }

    #[test]
    fn approximate_activity_does_not_guess_kind_of_unlisted_chat() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let mut msg = message(1);
        msg.peer_id = -1_000_000_000_088;
        msg.sender_id = Some(42);
        msg.topic_id = Some(21);
        save_messages(&mut conn, &[msg]).unwrap();
        let act = approximate_user_action(&conn, 42).unwrap().unwrap();
        assert_eq!(act.peer_kind, None);
        assert_eq!(act.topic_id, Some(21));
        // A broadcast source is not classified as a group for navigation.
        let mut broadcast = dialog(-1_000_000_000_089, "Channel");
        broadcast.kind = "channel".into();
        save_dialogs(&mut conn, 0, &[broadcast], false).unwrap();
        let mut msg = message(2);
        msg.peer_id = -1_000_000_000_089;
        msg.sender_id = Some(42);
        msg.date = 2000;
        save_messages(&mut conn, &[msg]).unwrap();
        let act = approximate_user_action(&conn, 42).unwrap().unwrap();
        assert_eq!(act.peer_kind.as_deref(), Some("channel"));
    }

    #[test]
    fn ghost_exception_roundtrip() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();

        // Nothing set: no exception.
        assert!(!ghost_exception(&conn, 42).unwrap());

        // Set on: exception exists.
        set_ghost_exception(&mut conn, 42, true).unwrap();
        assert!(ghost_exception(&conn, 42).unwrap());

        // Set on again: still there (idempotent).
        set_ghost_exception(&mut conn, 42, true).unwrap();
        assert!(ghost_exception(&conn, 42).unwrap());

        // Set off: exception removed.
        set_ghost_exception(&mut conn, 42, false).unwrap();
        assert!(!ghost_exception(&conn, 42).unwrap());

        // A different peer is unaffected.
        set_ghost_exception(&mut conn, 99, true).unwrap();
        assert!(ghost_exception(&conn, 99).unwrap());
        assert!(!ghost_exception(&conn, 42).unwrap());
    }

    #[test]
    fn ghost_typing_exception_roundtrip() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();

        // Nothing set: no exception.
        assert!(!ghost_typing_exception(&conn, 42).unwrap());

        // Set on: exception exists.
        set_ghost_typing_exception(&mut conn, 42, true).unwrap();
        assert!(ghost_typing_exception(&conn, 42).unwrap());

        // Set on again: still there (idempotent).
        set_ghost_typing_exception(&mut conn, 42, true).unwrap();
        assert!(ghost_typing_exception(&conn, 42).unwrap());

        // Set off: exception removed.
        set_ghost_typing_exception(&mut conn, 42, false).unwrap();
        assert!(!ghost_typing_exception(&conn, 42).unwrap());

        // A different peer is unaffected.
        set_ghost_typing_exception(&mut conn, 99, true).unwrap();
        assert!(ghost_typing_exception(&conn, 99).unwrap());
        assert!(!ghost_typing_exception(&conn, 42).unwrap());

        // The typing table is independent of the read-receipt exceptions.
        set_ghost_exception(&mut conn, 42, true).unwrap();
        assert!(ghost_exception(&conn, 42).unwrap());
        assert!(!ghost_typing_exception(&conn, 42).unwrap());
    }

    fn commit_preview_page(
        conn: &mut Connection,
        save: bool,
        snapshot: HistorySnapshot,
        rows: &[MessageRow],
    ) -> SyncedHistory {
        let tx = conn.transaction().unwrap();
        let result = sync_history_page_in_tx(&tx, save, 7, 4, rows, snapshot).unwrap();
        tx.commit().unwrap();
        result
    }

    #[test]
    fn history_foreign_page_preserves_target_rows_pins_and_preview() {
        for save in [false, true] {
            let db = store::open(":memory:").unwrap();
            let mut conn = db.lock().unwrap();
            let d = DialogRow {
                last_id: 9,
                ..dialog(7, "Target")
            };
            save_dialogs(&mut conn, 0, &[d], false).unwrap();
            save_messages(&mut conn, &[message(8)]).unwrap();
            set_local_message_pin(&mut conn, 7, 8, true, 1).unwrap();
            let snapshot = history_snapshot(&conn, 7, None).unwrap();
            let foreign = MessageRow {
                peer_id: 42,
                ..message(8)
            };
            let result = commit_preview_page(&mut conn, save, snapshot, &[foreign]);
            assert!(result.deleted_ids.is_empty() && result.unread_changed.is_empty());
            assert!(!get_message(&conn, 7, 8).unwrap().deleted);
            assert!(get_message(&conn, 42, 8).is_some());
            assert_eq!(list_local_message_pins(&conn, 7).unwrap().len(), 1);
            let preview = &load_dialogs(&conn).unwrap()[0];
            assert_eq!((preview.last_id, preview.unread), (9, 3));
        }
    }

    #[test]
    fn history_preview_repairs_a_retained_deletion_once_without_rewriting_it() {
        for save in [false, true] {
            for (outgoing, read_max, unread, expected) in [
                (false, 0, 1, 0),
                (false, 0, 2, 1),
                (true, 0, 1, 1),
                (false, 9, 1, 1),
            ] {
                let db = store::open(":memory:").unwrap();
                let mut conn = db.lock().unwrap();
                let older = MessageRow {
                    outgoing: false,
                    ..message(8)
                };
                let retained = MessageRow {
                    outgoing,
                    ..message(9)
                };
                save_messages(&mut conn, &[older.clone(), retained]).unwrap();
                mark_messages_deleted(&mut conn, Some(7), &[9]).unwrap();
                conn.execute(
                    "UPDATE messages SET media_path = '/kept.jpg', deleted_at = 123 WHERE peer_id = 7 AND id = 9",
                    [],
                ).unwrap();
                // A delayed dialog page can insert a preview after a local deletion.
                let d = DialogRow {
                    last_id: 9,
                    last_outgoing: outgoing,
                    read_inbox_max_id: read_max,
                    unread,
                    ..dialog(7, "Offline")
                };
                save_dialogs(&mut conn, 0, &[d], false).unwrap();
                set_unread_mark(&conn, 7, true).unwrap();
                let first = history_snapshot(&conn, 7, None).unwrap();
                let replay = history_snapshot(&conn, 7, None).unwrap();
                let rows = [older];
                let sync = commit_preview_page(&mut conn, save, first, &rows);
                let preview = &load_dialogs(&conn).unwrap()[0];
                assert_eq!((preview.last_id, preview.unread), (8, expected));
                assert!(preview.unread_mark);
                assert_eq!(sync.deleted_ids, [9]);
                assert_eq!(
                    sync.unread_changed,
                    if unread != expected { vec![7] } else { vec![] }
                );
                let fresh = history_snapshot(&conn, 7, None).unwrap();
                for snapshot in [replay, fresh] {
                    let repeated = commit_preview_page(&mut conn, save, snapshot, &rows);
                    assert!(repeated.deleted_ids.is_empty());
                    assert!(repeated.unread_changed.is_empty());
                }
                assert_eq!(load_dialogs(&conn).unwrap()[0].unread, expected);
                let kept = get_message(&conn, 7, 9).unwrap();
                assert!(kept.deleted);
                assert_eq!(kept.text, "message 9");
                assert_eq!(kept.deleted_at, Some(123));
                assert_eq!(kept.media_path.as_deref(), Some("/kept.jpg"));
                assert!(!is_tombstoned(&conn, 7, 9).unwrap());
                assert_eq!(
                    deletion_choices(&conn, Some(7), &[9]).unwrap().get(&9),
                    Some(&true)
                );
            }
        }
    }

    #[test]
    fn history_preview_returned_incoming_keeps_its_unread_slot() {
        for save in [false, true] {
            for unread in [1, 2] {
                let db = store::open(":memory:").unwrap();
                let mut conn = db.lock().unwrap();
                let d = DialogRow {
                    last_id: 9,
                    unread,
                    ..dialog(7, "Offline")
                };
                save_dialogs(&mut conn, 0, &[d], false).unwrap();
                save_messages(
                    &mut conn,
                    &[MessageRow {
                        outgoing: false,
                        ..message(8)
                    }],
                )
                .unwrap();
                let first = history_snapshot(&conn, 7, None).unwrap();
                let replay = history_snapshot(&conn, 7, None).unwrap();
                let sync = commit_preview_page(&mut conn, save, first, &[message(9)]);
                let preview = &load_dialogs(&conn).unwrap()[0];
                assert_eq!((preview.last_id, preview.unread), (9, 1));
                assert_eq!(sync.deleted_ids, [8]);
                assert_eq!(
                    sync.unread_changed,
                    if unread == 2 { vec![7] } else { vec![] }
                );
                let repeated = commit_preview_page(&mut conn, save, replay, &[message(9)]);
                assert!(repeated.deleted_ids.is_empty());
                assert!(repeated.unread_changed.is_empty());
                assert_eq!(load_dialogs(&conn).unwrap()[0].unread, 1);
            }
        }
    }

    #[test]
    fn history_preview_stale_reply_spares_newer_preview_and_retained_choice() {
        for save in [false, true] {
            let db = store::open(":memory:").unwrap();
            let mut conn = db.lock().unwrap();
            save_messages(
                &mut conn,
                &[
                    MessageRow {
                        outgoing: false,
                        ..message(8)
                    },
                    message(9),
                ],
            )
            .unwrap();
            mark_messages_deleted(&mut conn, Some(7), &[9]).unwrap();
            let d = DialogRow {
                last_id: 9,
                unread: 1,
                ..dialog(7, "Offline")
            };
            save_dialogs(&mut conn, 0, &[d], false).unwrap();
            let snapshot = history_snapshot(&conn, 7, None).unwrap();
            // The new incoming preview arrived before its message body.
            conn.execute("UPDATE dialogs SET last_id = 10 WHERE peer_id = 7", [])
                .unwrap();
            let sync = commit_preview_page(&mut conn, save, snapshot, &[message(7)]);
            assert_eq!(sync.deleted_ids, [8]);
            assert!(sync.unread_changed.is_empty());
            let d = &load_dialogs(&conn).unwrap()[0];
            assert_eq!((d.last_id, d.unread), (10, 1));
            assert!(get_message(&conn, 7, 9).unwrap().deleted);
            assert!(!is_tombstoned(&conn, 7, 10).unwrap());
        }
    }

    #[test]
    fn history_preview_honors_existing_deletion_choice_and_merges_unread_once() {
        for keep in [false, true] {
            let db = store::open(":memory:").unwrap();
            let mut conn = db.lock().unwrap();
            delete_messages(&mut conn, keep, Some(7), &[9]).unwrap();
            let d = DialogRow {
                last_id: 9,
                unread: 2,
                ..dialog(7, "Offline")
            };
            save_dialogs(&mut conn, 0, &[d], false).unwrap();
            save_messages(
                &mut conn,
                &[
                    MessageRow {
                        outgoing: false,
                        ..message(8)
                    },
                    message(7),
                ],
            )
            .unwrap();
            let snapshot = history_snapshot(&conn, 7, None).unwrap();
            let sync = commit_preview_page(&mut conn, !keep, snapshot, &[message(7)]);
            assert_eq!(sync.deleted_ids, [8, 9]);
            assert_eq!(sync.unread_changed, [7]);
            let d = &load_dialogs(&conn).unwrap()[0];
            assert_eq!((d.last_id, d.unread), (7, 0));
            let choices = deletion_choices(&conn, Some(7), &[8, 9]).unwrap();
            assert_eq!(choices.get(&8), Some(&!keep));
            assert_eq!(choices.get(&9), Some(&keep));
        }
    }

    #[test]
    fn history_reconcile_refreshes_offline_preview_with_confirmed_successor() {
        for save in [false, true] {
            let db = store::open(":memory:").unwrap();
            let mut conn = db.lock().unwrap();
            let d = DialogRow {
                last_id: 9,
                last_text: "gone".into(),
                unread: 1,
                ..dialog(7, "Offline")
            };
            save_dialogs(&mut conn, 0, &[d], false).unwrap();
            save_messages(&mut conn, &[message(9)]).unwrap();
            sync_history_page(&mut conn, save, 7, None, 4, &[message(8)]).unwrap();
            let preview = &load_dialogs(&conn).unwrap()[0];
            assert_eq!(preview.last_id, 8);
            assert_eq!(preview.last_text, "message 8");
            assert_eq!(preview.unread, 0);
            assert_eq!(
                get_message(&conn, 7, 9).map(|m| m.deleted),
                save.then_some(true)
            );
        }
    }

    #[test]
    fn history_reconcile_does_not_fill_a_filtered_page_from_a_distant_cache_segment() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(&mut conn, &[message(1)]).unwrap();
        delete_messages(&mut conn, false, Some(7), &[99]).unwrap();
        let page =
            sync_history_page(&mut conn, false, 7, None, 2, &[message(100), message(99)]).unwrap();
        assert_eq!(
            ids(&page),
            [100],
            "using 1 as a cursor would skip messages 2 through 98"
        );
        assert!(get_message(&conn, 7, 1).is_some());
        assert!(get_message(&conn, 7, 99).is_none());
    }

    #[test]
    fn syncing_a_page_drops_remotely_deleted_messages() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(&mut conn, &(1..=10).map(message).collect::<Vec<_>>()).unwrap();

        // Full page of 3 covering IDs 7..=10, where 9 is gone on the server.
        let fresh = [message(10), message(8), message(7)];
        sync_history_page(&mut conn, false, 7, None, 3, &fresh).unwrap();
        assert_eq!(
            ids(&load_messages(&conn, 7, None, 20).unwrap()),
            [10, 8, 7, 6, 5, 4, 3, 2, 1]
        );

        // Short page before 7: the server has only 5 left, the rest are gone.
        sync_history_page(&mut conn, false, 7, Some(7), 3, &[message(5)]).unwrap();
        assert_eq!(
            ids(&load_messages(&conn, 7, None, 20).unwrap()),
            [10, 8, 7, 5]
        );
    }

    #[test]
    fn delivery_deletion_counts_uncached_incoming_preview_once() {
        for keep in [false, true] {
            for scoped in [false, true] {
                let db = store::open(":memory:").unwrap();
                let mut conn = db.lock().unwrap();
                let peer_id = if scoped { CHANNEL_ID_CEILING - 1 } else { 7 };
                let scope = scoped.then_some(peer_id);
                let other = CHANNEL_ID_CEILING - 2;
                let preview = |peer| DialogRow {
                    last_id: 9,
                    unread: 1,
                    ..dialog(peer, "Test")
                };
                save_dialogs(&mut conn, 0, &[preview(peer_id), preview(other)], false).unwrap();
                save_messages(
                    &mut conn,
                    &[MessageRow {
                        peer_id,
                        outgoing: false,
                        ..message(8)
                    }],
                )
                .unwrap();
                let unread = |peer| {
                    conn.query_row(
                        "SELECT unread FROM dialogs WHERE peer_id = ?1",
                        [peer],
                        |r| r.get::<_, i32>(0),
                    )
                    .unwrap()
                };
                assert_eq!(
                    apply_deletion_inner(&conn, keep, scope, &[9, 9]).unwrap(),
                    [peer_id]
                );
                assert_eq!(unread(peer_id), 0);
                assert_eq!(unread(other), 1);
                assert!(
                    apply_deletion_inner(&conn, keep, scope, &[9])
                        .unwrap()
                        .is_empty()
                );
                assert_eq!(get_message(&conn, peer_id, 8).unwrap().id, 8);
            }
        }
    }

    #[test]
    fn delivery_deletion_respects_read_and_outgoing_previews() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(
            &mut conn,
            0,
            &[
                DialogRow {
                    last_id: 9,
                    unread: 1,
                    read_inbox_max_id: 9,
                    ..dialog(7, "Read")
                },
                DialogRow {
                    last_id: 10,
                    unread: 1,
                    last_outgoing: true,
                    ..dialog(8, "Outgoing")
                },
                DialogRow {
                    last_id: 12,
                    unread: 3,
                    ..dialog(9, "Mixed")
                },
            ],
            false,
        )
        .unwrap();
        save_messages(
            &mut conn,
            &[MessageRow {
                peer_id: 9,
                ..message(11)
            }],
        )
        .unwrap();
        assert_eq!(
            apply_deletion_inner(&conn, false, None, &[9, 10, 11, 11, 12, 12]).unwrap(),
            [9]
        );
        assert!(load_dialogs(&conn).unwrap().iter().all(|d| d.unread == 1));
    }

    #[test]
    fn delivery_deletion_retires_revisions_only_for_removed_copies() {
        for keep in [false, true] {
            for source in ["global", "peer", "history", "local"] {
                let db = store::open(":memory:").unwrap();
                let mut conn = db.lock().unwrap();
                let channel = local_channel_fixture(&conn);
                let peer_id = if source == "global" {
                    7
                } else {
                    channel.peer_id
                };
                let other = CHANNEL_ID_CEILING - 19;
                let post = |id| MessageRow {
                    peer_id,
                    ..message(id)
                };
                save_messages(
                    &mut conn,
                    &[
                        post(11),
                        post(12),
                        MessageRow {
                            media_path: Some("saved".into()),
                            ..post(13)
                        },
                        post(14),
                    ],
                )
                .unwrap();
                mark_messages_deleted(&mut conn, Some(peer_id), &[14]).unwrap();
                for id in 11..=14 {
                    save_revision(&conn, peer_id, id, "before", "[]", 1, 2).unwrap();
                }
                save_revision(&conn, other, 11, "other", "[]", 1, 2).unwrap();
                match source {
                    "history" => {
                        sync_history_page(&mut conn, keep, peer_id, None, 10, &[post(12)]).unwrap();
                    }
                    "local" => {
                        let snapshot = local_channel_snapshot(&conn, &channel).unwrap().unwrap();
                        reconcile_local_channel_deleted_in_tx(
                            &conn,
                            peer_id,
                            11,
                            &snapshot,
                            &[12].into_iter().collect(),
                            keep,
                            unix_now(),
                        )
                        .unwrap();
                    }
                    _ => delete_messages(
                        &mut conn,
                        keep,
                        (source == "peer").then_some(peer_id),
                        &[11, 11, 13, 14],
                    )
                    .unwrap(),
                }
                assert_eq!(
                    load_revisions(&conn, peer_id, 11).unwrap().len(),
                    usize::from(keep),
                    "{source}"
                );
                for (peer, id) in [(peer_id, 12), (peer_id, 13), (peer_id, 14), (other, 11)] {
                    assert_eq!(
                        load_revisions(&conn, peer, id).unwrap().len(),
                        1,
                        "{source} {peer} {id}"
                    );
                }
            }
        }
    }

    #[test]
    fn delivery_deletion_preserves_cached_choice_and_rolls_back_failed_revision_cleanup() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_revision(&conn, 7, 9, "before", "[]", 1, 2).unwrap();
        delete_messages(&mut conn, true, None, &[9]).unwrap();
        delete_messages(&mut conn, false, Some(7), &[9]).unwrap();
        assert_eq!(load_revisions(&conn, 7, 9).unwrap().len(), 1);
        save_dialogs(
            &mut conn,
            0,
            &[DialogRow {
                last_id: 11,
                unread: 1,
                ..dialog(7, "Rollback")
            }],
            false,
        )
        .unwrap();
        save_messages(&mut conn, &[message(11)]).unwrap();
        save_revision(&conn, 7, 11, "before", "[]", 1, 2).unwrap();
        conn.execute_batch(
            "CREATE TEMP TRIGGER abort_revision_delete BEFORE DELETE ON edited_message
             BEGIN SELECT RAISE(ABORT, 'test rollback'); END;",
        )
        .unwrap();
        assert!(delete_messages(&mut conn, false, None, &[11]).is_err());
        assert!(get_message(&conn, 7, 11).is_some());
        assert!(!is_tombstoned(&conn, 7, 11).unwrap());
        assert_eq!(load_revisions(&conn, 7, 11).unwrap().len(), 1);
        let d = &load_dialogs(&conn).unwrap()[0];
        assert_eq!((d.last_id, d.unread), (11, 1));
    }

    #[test]
    fn mark_messages_deleted_keeps_rows() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(&mut conn, &[message(1), message(2), message(3)]).unwrap();

        mark_messages_deleted(&mut conn, None, &[2]).unwrap();

        let rows = load_messages(&conn, 7, None, 10).unwrap();
        assert_eq!(rows.len(), 3, "row must survive the mark");
        let marked = rows.iter().find(|r| r.id == 2).unwrap();
        assert!(marked.deleted, "flag must be set");
        assert!(marked.deleted_at.is_some(), "deleted_at must be set");
        // Others stay untouched.
        assert!(!rows.iter().find(|r| r.id == 1).unwrap().deleted);
        assert!(!rows.iter().find(|r| r.id == 3).unwrap().deleted);
    }

    #[test]
    fn resync_preserves_deleted_flags() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(&mut conn, &(1..=5).map(message).collect::<Vec<_>>()).unwrap();
        mark_messages_deleted(&mut conn, None, &[3]).unwrap();

        // Save-mode sync over the whole span: server returns nothing.
        sync_history_page(&mut conn, true, 7, None, 5, &[]).unwrap();

        let rows = load_messages(&conn, 7, None, 20).unwrap();
        assert_eq!(rows.len(), 5, "save=true must not drop rows");
        let marked = rows.iter().find(|r| r.id == 3).unwrap();
        assert!(marked.deleted, "flag survives the resync");
    }

    #[test]
    fn save_off_history_sync_spares_previously_flagged_rows() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(&mut conn, &[message(1), message(2), message(3)]).unwrap();
        // Anti-delete had been on: id 2 was flagged as deleted locally.
        mark_messages_deleted(&mut conn, Some(7), &[2]).unwrap();

        // Anti-delete is now off and the server no longer returns id 2. The
        // flagged TEXT row is a local record and must survive the sync, not be
        // hard-deleted.
        sync_history_page(&mut conn, false, 7, None, 3, &[message(1), message(3)]).unwrap();

        let kept = get_message_checked(&conn, 7, 2)
            .unwrap()
            .expect("a previously flagged text row survives a save=false sync");
        assert!(kept.deleted, "its deleted flag stays");
    }

    #[test]
    fn save_off_hard_delete_spares_previously_flagged_rows() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(&mut conn, &[message(1), message(2)]).unwrap();
        mark_messages_deleted(&mut conn, Some(7), &[2]).unwrap();

        // A re-delivered deletion update for the already-flagged id, save off.
        delete_messages(&mut conn, false, Some(7), &[2]).unwrap();

        let kept = get_message_checked(&conn, 7, 2)
            .unwrap()
            .expect("a previously flagged row survives a hard delete with save off");
        assert!(kept.deleted);
    }

    #[test]
    fn save_off_elsewhere_hard_delete_spares_previously_flagged_rows() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(&mut conn, &[message(1), message(2)]).unwrap();
        mark_messages_deleted(&mut conn, None, &[2]).unwrap();

        // An account-wide deletion arrives without a peer: the "elsewhere"
        // branch matches any id-space above the channel ceiling.
        delete_messages(&mut conn, false, None, &[2]).unwrap();

        let kept = get_message_checked(&conn, 7, 2)
            .unwrap()
            .expect("a previously flagged row survives the elsewhere hard delete");
        assert!(kept.deleted);
    }

    #[test]
    fn history_sync_spares_live_messages_newer_than_the_page() {
        // A live message can commit between the server snapshot and the page
        // commit. It is newer than anything the page vouches for, so the
        // reconcile span must not reach it (N-01).
        for save in [true, false] {
            let db = store::open(":memory:").unwrap();
            let mut conn = db.lock().unwrap();
            let snapshot = history_snapshot(&conn, 7, None).unwrap();
            save_messages(&mut conn, &[message(4)]).unwrap();
            let page = [message(3), message(2), message(1)];
            let tx = conn.transaction().unwrap();
            sync_history_page_in_tx(&tx, save, 7, 3, &page, snapshot).unwrap();
            tx.commit().unwrap();
            let rows = load_messages(&conn, 7, None, 10).unwrap();
            let live = rows.iter().find(|r| r.id == 4).expect("live row survives");
            assert!(!live.deleted, "save={save}: live row must not be flagged");
        }
    }

    #[test]
    fn bounded_history_sync_spares_live_rows_after_an_empty_snapshot() {
        // The snapshot was empty; a live message arrives before the
        // empty page commits. Even an empty reconcile must not reach it.
        for save in [true, false] {
            let db = store::open(":memory:").unwrap();
            let mut conn = db.lock().unwrap();
            let snapshot = history_snapshot(&conn, 7, None).unwrap();
            save_messages(&mut conn, &[message(4)]).unwrap();
            let tx = conn.transaction().unwrap();
            sync_history_page_in_tx(&tx, save, 7, 3, &[], snapshot).unwrap();
            tx.commit().unwrap();
            let rows = load_messages(&conn, 7, None, 10).unwrap();
            let live = rows.iter().find(|r| r.id == 4).expect("live row survives");
            assert!(!live.deleted, "save={save}: live row must not be flagged");
        }
    }

    #[test]
    fn history_reconcile_respects_snapshot_even_with_explicit_offset() {
        for save in [false, true] {
            let db = store::open(":memory:").unwrap();
            let mut conn = db.lock().unwrap();
            save_messages(&mut conn, &[message(2)]).unwrap();
            let snapshot = history_snapshot(&conn, 7, Some(10)).unwrap();
            save_messages(&mut conn, &[message(4)]).unwrap();
            let tx = conn.transaction().unwrap();
            sync_history_page_in_tx(&tx, save, 7, 3, &[], snapshot).unwrap();
            tx.commit().unwrap();
            assert!(!get_message(&conn, 7, 4).expect("new arrival").deleted);
            assert!(get_message(&conn, 7, 2).is_none_or(|row| row.deleted));
        }
    }

    #[test]
    fn history_reconcile_forgets_translations_of_removed_messages() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(&mut conn, &[message(1), message(2)]).unwrap();
        for (peer, id) in [(7, 1), (7, 2), (8, 2)] {
            save_translation(&conn, peer, id, "ru", "google", "текст", &[], 100).unwrap();
        }
        sync_history_page(&mut conn, false, 7, None, 3, &[message(1)]).unwrap();
        assert!(
            cached_translation(&conn, 7, 2, "ru", "google")
                .unwrap()
                .is_none()
        );
        assert!(
            cached_translation(&conn, 7, 1, "ru", "google")
                .unwrap()
                .is_some()
        );
        assert!(
            cached_translation(&conn, 8, 2, "ru", "google")
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn ephemeral_flag_roundtrips() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        // A TTL photo is flagged ephemeral; the flag must survive the disk
        // round trip like any other ordinary message field.
        save_messages(
            &mut conn,
            &[MessageRow {
                ephemeral: true,
                ..message(11)
            }],
        )
        .unwrap();
        let rows = load_messages(&conn, 7, None, 5).unwrap();
        assert_eq!(rows.len(), 1);
        assert!(rows[0].ephemeral, "ephemeral flag must round-trip");

        // Re-upserting a non-ephemeral copy (fresh from network) clears it,
        // just like `text` or `kind` would be replaced.
        save_messages(
            &mut conn,
            &[MessageRow {
                ephemeral: false,
                ..message(11)
            }],
        )
        .unwrap();
        assert!(!load_messages(&conn, 7, None, 5).unwrap()[0].ephemeral);
    }

    #[test]
    fn save_messages_keeps_deleted_row_intact() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(&mut conn, &[message(4)]).unwrap();
        mark_messages_deleted(&mut conn, None, &[4]).unwrap();

        // A fresh copy from the network has deleted=false; the upsert must
        // not clobber the local flag.
        save_messages(&mut conn, &[message(4)]).unwrap();

        let rows = load_messages(&conn, 7, None, 10).unwrap();
        assert_eq!(rows.len(), 1);
        assert!(rows[0].deleted, "flag survives a fresh network row");
        assert!(rows[0].deleted_at.is_some());
    }

    #[test]
    fn forward_fields_survive_edit_and_delete() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(
            &mut conn,
            &[MessageRow {
                fwd_name: "Ann".into(),
                fwd_date: 1_700_000_000,
                ..message(1)
            }],
        )
        .unwrap();
        // The header round-trips through the disk cache.
        let row = get_message(&conn, 7, 1).unwrap();
        assert_eq!(row.fwd_name, "Ann");
        assert_eq!(row.fwd_date, 1_700_000_000);

        // An edit carries no forward header (empty name, zero date): the
        // upsert must keep the stored one, like `stripped` does.
        save_messages(
            &mut conn,
            &[MessageRow {
                text: "edited".into(),
                edited: true,
                ..message(1)
            }],
        )
        .unwrap();
        let row = get_message(&conn, 7, 1).unwrap();
        assert_eq!(row.text, "edited", "the edit itself applies");
        assert_eq!(row.fwd_name, "Ann", "fwd_name survives the edit");
        assert_eq!(row.fwd_date, 1_700_000_000, "fwd_date survives the edit");

        // Anti-delete: the row is flagged, then a live network copy arrives
        // without the header — both the flag and the header stay.
        mark_messages_deleted(&mut conn, None, &[1]).unwrap();
        save_messages(&mut conn, &[message(1)]).unwrap();
        let row = get_message(&conn, 7, 1).unwrap();
        assert!(row.deleted, "anti-delete flag survives");
        assert_eq!(
            row.fwd_name, "Ann",
            "fwd_name survives the deleted-row upsert"
        );
        assert_eq!(
            row.fwd_date, 1_700_000_000,
            "fwd_date survives the deleted-row upsert"
        );

        // A real forward header on a later row DOES replace the old one.
        save_messages(
            &mut conn,
            &[MessageRow {
                fwd_name: "Bob".into(),
                fwd_date: 1_800_000_000,
                ..message(1)
            }],
        )
        .unwrap();
        let row = get_message(&conn, 7, 1).unwrap();
        assert_eq!(row.fwd_name, "Bob");
        assert_eq!(row.fwd_date, 1_800_000_000);
    }

    fn poll() -> PollData {
        PollData {
            poll_id: 42,
            question: "Tea or coffee?".into(),
            answers: vec![
                PollAnswer {
                    text: "Tea".into(),
                    option: "AA==".into(),
                    voters: 3,
                    chosen: false,
                    correct: false,
                },
                PollAnswer {
                    text: "Coffee".into(),
                    option: "AQ==".into(),
                    voters: 9,
                    chosen: true,
                    correct: false,
                },
            ],
            total_voters: 12,
            closed: false,
            public_voters: true,
            multiple_choice: false,
            quiz: false,
            hide_results_until_close: false,
            creator: false,
            has_results: true,
            solution: String::new(),
        }
    }

    #[test]
    fn poll_payload_survives_edit_and_delete() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(
            &mut conn,
            &[MessageRow {
                kind: "poll".into(),
                poll: Some(poll()),
                ..message(1)
            }],
        )
        .unwrap();

        // The payload round-trips through poll_json, and poll_id is stored
        // in its own column so updates naming only the poll find the row.
        let row = get_message(&conn, 7, 1).unwrap();
        assert_eq!(row.poll, Some(poll()));
        assert_eq!(poll_message(&conn, 42, None), Some((7, 1)));
        assert_eq!(poll_message(&conn, 42, Some(7)), Some((7, 1)));
        assert_eq!(poll_message(&conn, 42, Some(8)), None, "peer-scoped lookup");
        assert_eq!(poll_message(&conn, 99, None), None, "unknown poll");

        // A plain edit carries no poll: the payload must survive it.
        save_messages(
            &mut conn,
            &[MessageRow {
                text: "edited".into(),
                edited: true,
                ..message(1)
            }],
        )
        .unwrap();
        let row = get_message(&conn, 7, 1).unwrap();
        assert_eq!(row.text, "edited");
        assert_eq!(row.poll, Some(poll()), "poll survives the edit");

        // Anti-delete: flagged row + a live network copy without the poll.
        mark_messages_deleted(&mut conn, None, &[1]).unwrap();
        save_messages(&mut conn, &[message(1)]).unwrap();
        let row = get_message(&conn, 7, 1).unwrap();
        assert!(row.deleted);
        assert_eq!(
            row.poll,
            Some(poll()),
            "poll survives the deleted-row upsert"
        );

        // A live poll update DOES replace the payload (set_poll path).
        let mut updated = poll();
        updated.total_voters = 20;
        updated.closed = true;
        set_poll(&conn, 7, 1, &updated).unwrap();
        let row = get_message(&conn, 7, 1).unwrap();
        assert_eq!(row.poll, Some(updated));
        assert!(row.deleted, "set_poll must not touch the anti-delete flag");
    }

    /// The entities decoder must match the inline
    /// `serde_json::from_str(..).unwrap_or_default()` it replaced on every
    /// input shape: only a well-formed array decodes to elements.
    #[test]
    fn decode_entities_matches_the_serde_fallback() {
        assert!(decode_entities("").is_empty());
        assert!(decode_entities("[]").is_empty());
        assert!(
            decode_entities("  ").is_empty(),
            "whitespace is not a value"
        );
        assert!(decode_entities("null").is_empty(), "null is not a Vec");
        assert!(
            decode_entities("{oops").is_empty(),
            "malformed JSON falls back to empty"
        );
        assert_eq!(
            decode_entities(r#"[{"kind":"bold","offset":0,"length":2}]"#),
            vec![Entity {
                kind: "bold".into(),
                offset: 0,
                length: 2,
                target: None
            }]
        );
    }

    #[test]
    fn revisions_roundtrip_newest_first() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();

        // Nothing archived yet, and an unknown message has no history.
        assert!(load_revisions(&conn, 7, 1).unwrap().is_empty());

        let entities = vec![Entity {
            kind: "bold".into(),
            offset: 0,
            length: 2,
            target: None,
        }];
        let json = serde_json::to_string(&entities).unwrap();
        save_revision(&conn, 7, 1, "first", &json, 100, 500).unwrap();
        save_revision(&conn, 7, 1, "second", "[]", 100, 900).unwrap();
        // Another message's revision must not leak into this one's history.
        save_revision(&conn, 7, 2, "other", "[]", 100, 700).unwrap();

        let revisions = load_revisions(&conn, 7, 1).unwrap();
        assert_eq!(revisions.len(), 2);
        assert_eq!(revisions[0].text, "second", "newest first");
        assert_eq!(revisions[0].saved_at, 900);
        assert_eq!(revisions[1].text, "first");
        assert_eq!(revisions[1].entities, entities, "entities decode from JSON");
        assert_eq!(revisions[1].date, 100);
        assert!(load_revisions(&conn, 8, 1).unwrap().is_empty(), "per-peer");
    }

    #[test]
    fn get_message_reads_one_row_by_primary_key() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(&mut conn, &[message(3), message(4)]).unwrap();

        // The single-row lookup decodes exactly like the page load.
        assert_eq!(get_message(&conn, 7, 3), Some(message(3)));
        assert_eq!(get_message(&conn, 7, 4), Some(message(4)));
        assert_eq!(get_message(&conn, 7, 99), None);
        assert_eq!(get_message(&conn, 8, 3), None);
    }

    #[test]
    fn live_cache_budget_spares_anti_delete_rows() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        // 5005 live rows plus 3 the server deleted (the OLDEST ones — they
        // sit far below the trim threshold and must still survive).
        save_messages(&mut conn, &(1..=5008).map(message).collect::<Vec<_>>()).unwrap();
        mark_messages_deleted(&mut conn, None, &[1, 2, 3]).unwrap();

        trim_live_messages(&conn, 7, 5000).unwrap();

        fn count(conn: &Connection, deleted: i64) -> i64 {
            conn.query_row(
                "SELECT count(*) FROM messages WHERE peer_id = 7 AND deleted = ?1",
                [deleted],
                |row| row.get(0),
            )
            .unwrap()
        }
        assert_eq!(count(&conn, 0), 5000, "the newest 5000 live rows stay");
        assert_eq!(count(&conn, 1), 3, "anti-delete rows are never trimmed");
        let oldest_live: i32 = conn
            .query_row(
                "SELECT min(id) FROM messages WHERE peer_id = 7 AND deleted = 0",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(oldest_live, 9);
        for id in [1, 2, 3] {
            assert!(
                get_message(&conn, 7, id).unwrap().deleted,
                "row {id} survives"
            );
        }

        // Under the cap nothing goes, and a second trim is a no-op.
        trim_live_messages(&conn, 7, 5000).unwrap();
        assert_eq!(count(&conn, 0), 5000);
        trim_live_messages(&conn, 7, 6000).unwrap();
        assert_eq!(count(&conn, 0), 5000);
        // Another chat's rows are untouched by this chat's trim.
        save_messages(
            &mut conn,
            &[MessageRow {
                peer_id: 8,
                ..message(1)
            }],
        )
        .unwrap();
        trim_live_messages(&conn, 7, 5000).unwrap();
        assert_eq!(count(&conn, 0), 5000);
        assert_eq!(count(&conn, 1), 3);
        assert!(get_message(&conn, 8, 1).is_some());
    }

    #[test]
    fn sync_history_page_applies_the_budget() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let in_chat = |id: i32| MessageRow {
            peer_id: 8,
            ..message(id)
        };
        save_messages(&mut conn, &(1..=5005).map(in_chat).collect::<Vec<_>>()).unwrap();

        // A short page at the very start of the chat: the sync itself keeps
        // every row, but the budget at its end trims down to the cap.
        sync_history_page(&mut conn, false, 8, Some(2), 5, &[in_chat(1)]).unwrap();
        let live: i64 = conn
            .query_row(
                "SELECT count(*) FROM messages WHERE peer_id = 8 AND deleted = 0",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(live, 5000);
    }

    #[test]
    fn history_trim_never_evicts_the_requested_span() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(&mut conn, &(1..=5005).map(message).collect::<Vec<_>>()).unwrap();
        conn.execute(
            "UPDATE messages SET media_path = '/kept.jpg' WHERE peer_id = 7 AND id = 1",
            [],
        )
        .unwrap();

        let page =
            sync_history_page(&mut conn, false, 7, Some(4), 3, &[message(3), message(2)]).unwrap();

        assert_eq!(
            ids(&page),
            [3, 2, 1],
            "the fetched rows and preserved chip stay returnable"
        );
        assert!(page[2].deleted, "the spared chip is no longer live");
        assert!(page[2].deleted_at.is_some());
        let live: i64 = conn
            .query_row(
                "SELECT count(*) FROM messages WHERE peer_id = 7 AND deleted = 0",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            live, LIVE_MESSAGE_CAP as i64,
            "the exemption does not inflate the budget"
        );
    }

    #[test]
    fn history_trim_preserves_a_full_middle_page() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(&mut conn, &(1..=5005).map(message).collect::<Vec<_>>()).unwrap();

        let page =
            sync_history_page(&mut conn, false, 7, Some(6), 2, &[message(5), message(4)]).unwrap();

        assert_eq!(
            ids(&page),
            [5, 4],
            "the requested middle span is read inside the history transaction"
        );
        let live: i64 = conn
            .query_row(
                "SELECT count(*) FROM messages WHERE peer_id = 7 AND deleted = 0",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(live, LIVE_MESSAGE_CAP as i64);
    }

    #[test]
    fn storage_recheck_duplicate_history_keeps_newest_version_and_original_coverage() {
        for dates in [[300, 200], [200, 300]] {
            let db = store::open(":memory:").unwrap();
            let mut conn = db.lock().unwrap();
            save_messages(&mut conn, &[message(1), message(10)]).unwrap();
            let rows = dates.map(|date| MessageRow {
                edited: true,
                edit_date: Some(date),
                text: format!("version {date}"),
                file_name: format!("{date}.jpg"),
                ..message(10)
            });
            sync_history_page(&mut conn, false, 7, None, 2, &rows).unwrap();
            let newest = get_message(&conn, 7, 10).unwrap();
            assert_eq!(newest.edit_date, Some(300));
            assert_eq!(newest.text, "version 300");
            assert_eq!(newest.file_name, "300.jpg");
            let revisions = load_revisions(&conn, 7, 10).unwrap();
            assert_eq!(revisions.len(), 1);
            assert_eq!(revisions[0].text, "message 10");
            assert!(get_message(&conn, 7, 1).is_some());
        }
    }

    #[test]
    fn history_scopes_duplicate_winners_and_stale_edit_guards_to_each_peer() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let other = CHANNEL_ID_CEILING - 1;
        let protected = MessageRow {
            peer_id: other,
            edited: true,
            edit_date: Some(8),
            text: "protected".into(),
            ..message(10)
        };
        save_messages(&mut conn, &[message(1), message(10), protected.clone()]).unwrap();
        let rows = [
            MessageRow {
                edit_date: Some(7),
                text: "stale".into(),
                ..protected
            },
            MessageRow {
                text: "first".into(),
                ..message(10)
            },
            MessageRow {
                text: "last".into(),
                ..message(10)
            },
        ];
        sync_history_page(&mut conn, false, 7, None, 4, &rows).unwrap();
        assert!(get_message(&conn, 7, 1).is_some());
        assert_eq!(get_message(&conn, 7, 10).unwrap().text, "last");
        assert_eq!(get_message(&conn, other, 10).unwrap().text, "protected");
        assert_eq!(load_revisions(&conn, 7, 10).unwrap().len(), 1);
        assert!(load_revisions(&conn, other, 10).unwrap().is_empty());
    }

    #[test]
    fn history_compares_noncanonical_entities_and_archives_format_changes() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let mut row = message(1);
        save_messages(&mut conn, std::slice::from_ref(&row)).unwrap();
        conn.execute("UPDATE messages SET entities = '[ ]'", [])
            .unwrap();
        sync_history_page(&mut conn, false, 7, None, 1, std::slice::from_ref(&row)).unwrap();
        assert!(load_revisions(&conn, 7, 1).unwrap().is_empty());
        row.entities.push(Entity {
            kind: "bold".into(),
            offset: 0,
            length: 2,
            target: None,
        });
        for _ in 0..2 {
            sync_history_page(&mut conn, false, 7, None, 1, std::slice::from_ref(&row)).unwrap();
        }
        let revisions = load_revisions(&conn, 7, 1).unwrap();
        assert_eq!(revisions.len(), 1);
        assert!(revisions[0].entities.is_empty());
        assert_eq!(get_message(&conn, 7, 1).unwrap().entities, row.entities);
    }

    #[test]
    fn history_upsert_captures_real_edits_but_not_noise() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let entities = vec![Entity {
            kind: "bold".into(),
            offset: 0,
            length: 2,
            target: None,
        }];
        save_messages(
            &mut conn,
            &[MessageRow {
                text: "v1".into(),
                entities: entities.clone(),
                ..message(1)
            }],
        )
        .unwrap();
        let incoming = MessageRow {
            text: "v2".into(),
            edited: true,
            ..message(1)
        };

        sync_history_page(
            &mut conn,
            false,
            7,
            None,
            1,
            std::slice::from_ref(&incoming),
        )
        .unwrap();
        sync_history_page(&mut conn, false, 7, None, 1, &[incoming]).unwrap();

        let revisions = load_revisions(&conn, 7, 1).unwrap();
        assert_eq!(
            revisions.len(),
            1,
            "only the v1 -> v2 transition is archived"
        );
        assert_eq!(revisions[0].text, "v1");
        assert_eq!(revisions[0].entities, entities);
    }

    #[test]
    fn history_failure_rolls_back_reconcile_revision_and_upsert() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(
            &mut conn,
            &[
                message(1),
                MessageRow {
                    text: "v1".into(),
                    ..message(2)
                },
            ],
        )
        .unwrap();
        conn.execute_batch(
            "CREATE TRIGGER fail_history_upsert BEFORE UPDATE OF text ON messages
             WHEN NEW.id = 2 AND NEW.text = 'v2'
             BEGIN SELECT RAISE(ABORT, 'history failpoint'); END;",
        )
        .unwrap();

        let result = sync_history_page(
            &mut conn,
            false,
            7,
            None,
            2,
            &[MessageRow {
                text: "v2".into(),
                edited: true,
                ..message(2)
            }],
        );
        assert!(result.is_err(), "the injected upsert failure must escape");
        assert!(result.map(|_| ()).is_err());
        assert_eq!(ids(&load_messages(&conn, 7, None, 10).unwrap()), [2, 1]);
        assert_eq!(get_message(&conn, 7, 2).unwrap().text, "v1");
        assert!(
            load_revisions(&conn, 7, 2).unwrap().is_empty(),
            "the archived row rolls back too"
        );
    }

    #[test]
    fn dialog_read_outbox_reads_the_cached_value() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        assert_eq!(
            dialog_read_outbox(&conn, 1).unwrap(),
            None,
            "no cached dialog, no value"
        );
        save_dialogs(&mut conn, 0, &[dialog(1, "a")], false).unwrap();
        assert_eq!(dialog_read_outbox(&conn, 1).unwrap(), Some(0));
        set_read_outbox(&conn, 1, 5).unwrap();
        assert_eq!(dialog_read_outbox(&conn, 1).unwrap(), Some(5));
        set_read_outbox(&conn, 1, 3).unwrap();
        assert_eq!(
            dialog_read_outbox(&conn, 1).unwrap(),
            Some(5),
            "set_read_outbox keeps the MAX: the watermark never goes back"
        );
        assert_eq!(
            dialog_read_outbox(&conn, 2).unwrap(),
            None,
            "another peer is unaffected"
        );
    }

    #[test]
    fn set_read_outbox_only_bumps_live_rev_when_watermark_advances() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(1, "One")], false).unwrap();
        let rev = |c: &Connection| -> i64 {
            c.query_row("SELECT live_rev FROM dialogs WHERE peer_id = 1", [], |r| {
                r.get(0)
            })
            .unwrap()
        };
        let rev0 = rev(&conn);
        assert!(set_read_outbox_checked(&conn, 1, 5).unwrap());
        assert_eq!(rev(&conn), rev0 + 1);
        assert!(!set_read_outbox_checked(&conn, 1, 5).unwrap());
        assert_eq!(rev(&conn), rev0 + 1, "repeated watermark must not bump live_rev");
        assert!(!set_read_outbox_checked(&conn, 1, 3).unwrap());
        assert_eq!(rev(&conn), rev0 + 1, "older watermark must not bump live_rev");
        assert!(set_read_outbox_checked(&conn, 1, 6).unwrap());
        assert_eq!(rev(&conn), rev0 + 2);
    }

    #[test]
    fn ensure_live_dialog_inner_preserves_durable_read_outbox_floor() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        // Peer 1: watermark only in outbox_watermarks (no dialog row).
        conn.execute(
            "INSERT INTO outbox_watermarks (peer_id, max_id) VALUES (1, 42)",
            [],
        )
        .unwrap();
        // Peer 2: higher legacy receipt in read_receipts than outbox_watermarks.
        conn.execute(
            "INSERT INTO outbox_watermarks (peer_id, max_id) VALUES (2, 10)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO read_receipts (peer_id, max_id, at) VALUES (2, 55, 1000)",
            [],
        )
        .unwrap();
        for peer in [1_i64, 2] {
            let mut m = message(90);
            m.peer_id = peer;
            save_messages(&mut conn, &[m]).unwrap();
        }
        ensure_live_dialog_inner(&conn, 1, "user", "One", None, 90).unwrap();
        ensure_live_dialog_inner(&conn, 2, "user", "Two", None, 90).unwrap();
        assert_eq!(dialog_read_outbox(&conn, 1).unwrap(), Some(42));
        assert_eq!(dialog_read_outbox(&conn, 2).unwrap(), Some(55));
    }

    #[test]
    fn save_dialog_row_preserves_durable_read_outbox_floor_on_insert_and_update() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        conn.execute(
            "INSERT INTO outbox_watermarks (peer_id, max_id) VALUES (1, 42)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO read_receipts (peer_id, max_id, at) VALUES (2, 55, 1000)",
            [],
        )
        .unwrap();

        // INSERT with stale/0 read_outbox clamps against outbox_watermarks and read_receipts.
        let mut stale_1 = dialog(1, "One");
        stale_1.read_outbox = 0;
        let mut stale_2 = dialog(2, "Two");
        stale_2.read_outbox = 5;
        save_dialog_row(&conn, 0, &stale_1, None).unwrap();
        save_dialog_row(&conn, 1, &stale_2, None).unwrap();
        assert_eq!(dialog_read_outbox(&conn, 1).unwrap(), Some(42));
        assert_eq!(dialog_read_outbox(&conn, 2).unwrap(), Some(55));

        // Simulate stale cached dialogs.read_outbox below durable floor; ON CONFLICT update restores it.
        conn.execute("UPDATE dialogs SET read_outbox = 0 WHERE peer_id IN (1, 2)", [])
            .unwrap();
        save_dialog_row(&conn, 0, &stale_1, Some(0)).unwrap();
        save_dialog_row(&conn, 1, &stale_2, None).unwrap();
        assert_eq!(dialog_read_outbox(&conn, 1).unwrap(), Some(42));
        assert_eq!(dialog_read_outbox(&conn, 2).unwrap(), Some(55));

        // A strictly newer server read_outbox still advances.
        stale_1.read_outbox = 60;
        save_dialog_row(&conn, 0, &stale_1, None).unwrap();
        assert_eq!(dialog_read_outbox(&conn, 1).unwrap(), Some(60));
    }

    #[test]
    fn stale_dialog_page_repairs_read_floor_but_preserves_newer_mutation() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        let mut stale = dialog(1, "One");
        save_dialog_row(&conn, 0, &stale, None).unwrap();
        save_dialog_row(&conn, 1, &dialog(2, "Two"), None).unwrap();
        // Page in flight at revision 0; a snapshot had persisted a higher
        // read floor separately and mute was changed before this page arrived.
        conn.execute("INSERT INTO outbox_watermarks VALUES (1, 42)", []).unwrap();
        set_muted(&conn, 1, true).unwrap();
        stale.last_text = "stale preview".into();
        let state = || conn.query_row(
            "SELECT read_outbox, muted, last_text, live_rev FROM dialogs WHERE peer_id = 1",
            [], |r| Ok((r.get::<_, i32>(0)?, r.get::<_, bool>(1)?,
                        r.get::<_, String>(2)?, r.get::<_, i64>(3)?)),
        ).unwrap();
        save_dialog_row(&conn, 0, &stale, Some(0)).unwrap();
        assert_eq!(state(), (42, true, "hi".into(), 1));
        // Later snapshot may advance the monotonic field even across the same
        // stale fence; replaying older state cannot lower it or fake activity.
        stale.read_outbox = 55;
        save_dialog_row(&conn, 0, &stale, Some(0)).unwrap();
        stale.read_outbox = 1;
        save_dialog_row(&conn, 0, &stale, Some(0)).unwrap();
        assert_eq!(state(), (55, true, "hi".into(), 1));
        assert_eq!(dialog_read_outbox(&conn, 2).unwrap(), Some(0));
        assert!(read_receipts(&conn, 1, 20).unwrap().is_empty());
    }

    #[test]
    fn save_dialogs_with_pins_full_reset_preserves_read_outbox_watermark() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let mut seeded = dialog(1, "One");
        seeded.read_outbox = 37;
        save_dialogs_with_pins(&mut conn, 0, &[seeded], false, false).unwrap();

        // Full reset (generation == false, preserve_removed == false) without peer 1
        // must carry its read_outbox into outbox_watermarks before DELETE FROM dialogs.
        save_dialogs_with_pins(&mut conn, 0, &[dialog(2, "Two")], false, false).unwrap();
        assert_eq!(dialog_read_outbox(&conn, 1).unwrap(), None);
        assert_eq!(read_outbox_floor(&conn, 1).unwrap(), 37);

        // Re-inserting peer 1 with stale 0 read_outbox preserves 37.
        save_dialogs_with_pins(&mut conn, 0, &[dialog(1, "One")], false, false).unwrap();
        assert_eq!(dialog_read_outbox(&conn, 1).unwrap(), Some(37));
    }

    #[test]
    fn todo_json_roundtrips_with_entities_and_clears_on_plain_edit() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let mut row = MessageRow {
            kind: "todo".into(),
            file_name: "Plan\n☑ Secret".into(),
            todo: Some(TodoData {
                title: "Plan".into(),
                title_entities: vec![Entity {
                    kind: "bold".into(),
                    offset: 0,
                    length: 4,
                    target: None,
                }],
                items: vec![TodoItemData {
                    id: 7,
                    text: "Secret".into(),
                    entities: vec![Entity {
                        kind: "spoiler".into(),
                        offset: 0,
                        length: 6,
                        target: None,
                    }],
                    completed: true,
                }],
            }),
            ..message(992)
        };
        save_messages(&mut conn, std::slice::from_ref(&row)).unwrap();
        let cached = get_message(&conn, 7, 992).unwrap();
        assert_eq!(cached.todo, row.todo);
        assert_eq!(load_messages(&conn, 7, None, 10).unwrap()[0].todo, row.todo);
        row.kind = "text".into();
        row.todo = None;
        save_messages(&mut conn, std::slice::from_ref(&row)).unwrap();
        assert!(get_message(&conn, 7, 992).unwrap().todo.is_none());
    }

    #[test]
    fn apply_own_edit_and_deleted_fallback_mask_spoiler_entities_in_dialog_preview() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(7, "One")], false).unwrap();
        let spoiler = Entity {
            kind: "spoiler".into(),
            offset: 4,
            length: 6,
            target: None,
        };
        let older = MessageRow {
            id: 1,
            text: "Old secret".into(),
            entities: vec![spoiler.clone()],
            ..message(1)
        };
        let latest = MessageRow {
            id: 2,
            text: "New secret".into(),
            entities: vec![spoiler.clone()],
            ..message(2)
        };
        save_messages(&mut conn, &[older, latest]).unwrap();
        apply_own_edit(&mut conn, 7, 2, "Top secret", std::slice::from_ref(&spoiler)).unwrap();
        let last_text: String = conn
            .query_row("SELECT last_text FROM dialogs WHERE peer_id = 7", [], |r| r.get(0))
            .unwrap();
        assert_eq!(last_text, "Top ••••••");
        let _ = apply_deletion_inner(&mut conn, false, Some(7), &[2]).unwrap();
        let fallback_text: String = conn
            .query_row("SELECT last_text FROM dialogs WHERE peer_id = 7", [], |r| r.get(0))
            .unwrap();
        assert_eq!(fallback_text, "Old ••••••");
    }

    #[test]
    fn ensure_live_dialog_masks_spoiler_entities() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let peer_id = 4242;
        let msg = MessageRow {
            peer_id,
            id: 10,
            text: "Code: 123456".into(),
            entities: vec![Entity {
                kind: "spoiler".into(),
                offset: 6,
                length: 6,
                target: None,
            }],
            ..message(10)
        };
        save_messages(&mut conn, &[msg]).unwrap();
        ensure_live_dialog_inner(&conn, peer_id, "user", "Alice", None, 10).unwrap();
        let last_text: String = conn
            .query_row(
                "SELECT last_text FROM dialogs WHERE peer_id = ?1",
                [peer_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(last_text, "Code: ••••••");

        // A deleted message must not introduce a new dialog.
        let deleted_peer = 4243;
        let mut deleted_msg = MessageRow {
            peer_id: deleted_peer,
            id: 11,
            text: "Hidden secret".into(),
            entities: vec![Entity {
                kind: "spoiler".into(),
                offset: 7,
                length: 6,
                target: None,
            }],
            ..message(11)
        };
        deleted_msg.deleted = true;
        save_messages(&mut conn, &[deleted_msg]).unwrap();
        ensure_live_dialog_inner(&conn, deleted_peer, "user", "Bob", None, 11).unwrap();
        assert!(dialog_position(&conn, deleted_peer).unwrap().is_none());
    }

    #[test]
    fn refresh_local_channel_preview_masks_spoiler_entities() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        let channel = local_channel_fixture(&conn);
        let peer_id = channel.peer_id;
        let spoiler = |offset, length| Entity {
            kind: "spoiler".into(),
            offset,
            length,
            target: None,
        };
        let older = MessageRow {
            peer_id,
            id: 11,
            text: "Old secret".into(),
            entities: vec![spoiler(4, 6)],
            date: 110,
            ..message(11)
        };
        let latest = MessageRow {
            peer_id,
            id: 12,
            text: "Pin: 9876".into(),
            entities: vec![spoiler(5, 4)],
            date: 120,
            ..message(12)
        };
        save_local_channel_page_in_tx(&conn, peer_id, None, None, &[older, latest], true).unwrap();
        let last_text: String = conn
            .query_row(
                "SELECT last_text FROM local_channels WHERE peer_id = ?1",
                [peer_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(last_text, "Pin: ••••");

        // Deleting the latest post falls back to the older post with spoilers masked.
        conn.execute(
            "UPDATE messages SET deleted = 1 WHERE peer_id = ?1 AND id = 12",
            [peer_id],
        )
        .unwrap();
        refresh_local_channel_preview(&conn, peer_id).unwrap();
        let fallback_text: String = conn
            .query_row(
                "SELECT last_text FROM local_channels WHERE peer_id = ?1",
                [peer_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(fallback_text, "Old ••••••");
    }

    #[test]
    fn own_edit_archives_the_previous_version_and_writes_the_row() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let old_entities = vec![Entity {
            kind: "bold".into(),
            offset: 0,
            length: 2,
            target: None,
        }];
        let new_entities = vec![Entity {
            kind: "italic".into(),
            offset: 0,
            length: 2,
            target: None,
        }];
        save_messages(
            &mut conn,
            &[MessageRow {
                text: "v1".into(),
                entities: old_entities.clone(),
                ..message(1)
            }],
        )
        .unwrap();

        apply_own_edit(&conn, 7, 1, "v2", &new_entities).unwrap();

        let revisions = load_revisions(&conn, 7, 1).unwrap();
        assert_eq!(
            revisions.len(),
            1,
            "the accepted edit archives exactly one version"
        );
        assert_eq!(revisions[0].text, "v1");
        assert_eq!(revisions[0].entities, old_entities);
        assert_eq!(
            revisions[0].date,
            message(1).date,
            "a revision keeps the message's send date, not the save time"
        );
        let row = get_message(&conn, 7, 1).unwrap();
        assert_eq!(row.text, "v2");
        assert_eq!(row.entities, new_entities);
        assert!(
            row.edited,
            "a text edit always carries edit_date on the server"
        );
    }

    #[test]
    fn own_edit_twice_archives_once() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(
            &mut conn,
            &[MessageRow {
                text: "v1".into(),
                ..message(1)
            }],
        )
        .unwrap();

        apply_own_edit(&conn, 7, 1, "v2", &[]).unwrap();
        // The echo update (or a repeated call) sees v2 already there.
        apply_own_edit(&conn, 7, 1, "v2", &[]).unwrap();

        let revisions = load_revisions(&conn, 7, 1).unwrap();
        assert_eq!(revisions.len(), 1);
        assert_eq!(revisions[0].text, "v1");
    }

    #[test]
    fn own_edit_after_the_live_update_is_a_no_op() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(
            &mut conn,
            &[MessageRow {
                text: "v1".into(),
                ..message(1)
            }],
        )
        .unwrap();
        // The live path first: history sync archives v1 and upserts v2.
        sync_history_page(
            &mut conn,
            false,
            7,
            None,
            1,
            &[MessageRow {
                text: "v2".into(),
                edited: true,
                ..message(1)
            }],
        )
        .unwrap();

        apply_own_edit(&conn, 7, 1, "v2", &[]).unwrap();

        let revisions = load_revisions(&conn, 7, 1).unwrap();
        assert_eq!(
            revisions.len(),
            1,
            "the noisy duplicate must not archive v2"
        );
        assert_eq!(revisions[0].text, "v1");
    }

    #[test]
    fn own_edit_then_the_echo_update_archives_once() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(
            &mut conn,
            &[MessageRow {
                text: "v1".into(),
                ..message(1)
            }],
        )
        .unwrap();

        // The command path first: the accepted edit is written without
        // waiting for the echo (v1 archived, v2 in the row).
        apply_own_edit(&conn, 7, 1, "v2", &[]).unwrap();
        // Then the echo update arrives (here as a history page) and must
        // recognize its own payload: no second archive, no duplicate row.
        sync_history_page(
            &mut conn,
            false,
            7,
            None,
            1,
            &[MessageRow {
                text: "v2".into(),
                edited: true,
                ..message(1)
            }],
        )
        .unwrap();

        let revisions = load_revisions(&conn, 7, 1).unwrap();
        assert_eq!(revisions.len(), 1, "the echo must not archive v2 again");
        assert_eq!(revisions[0].text, "v1");
        assert_eq!(get_message(&conn, 7, 1).unwrap().text, "v2");
    }

    #[test]
    fn own_edit_without_a_cached_row_is_a_no_op() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        apply_own_edit(&conn, 7, 1, "v2", &[]).unwrap();
        assert!(load_revisions(&conn, 7, 1).unwrap().is_empty());
    }

    #[test]
    fn own_edit_entity_only_change_archives() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(
            &mut conn,
            &[MessageRow {
                text: "same".into(),
                ..message(1)
            }],
        )
        .unwrap();
        let entities = vec![Entity {
            kind: "bold".into(),
            offset: 0,
            length: 4,
            target: None,
        }];

        apply_own_edit(&conn, 7, 1, "same", &entities).unwrap();

        assert_eq!(load_revisions(&conn, 7, 1).unwrap().len(), 1);
        assert_eq!(get_message(&conn, 7, 1).unwrap().entities, entities);
    }

    #[test]
    fn own_edit_failure_rolls_back_the_revision() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(
            &mut conn,
            &[MessageRow {
                text: "v1".into(),
                ..message(1)
            }],
        )
        .unwrap();
        conn.execute_batch(
            "CREATE TRIGGER fail_own_edit BEFORE UPDATE OF text ON messages
             WHEN NEW.id = 1 AND NEW.text = 'v2'
             BEGIN SELECT RAISE(ABORT, 'own edit failpoint'); END;",
        )
        .unwrap();

        let result = apply_own_edit(&conn, 7, 1, "v2", &[]);
        assert!(result.is_err(), "the injected write failure must escape");
        assert!(
            load_revisions(&conn, 7, 1).unwrap().is_empty(),
            "the archived version rolls back with the row"
        );
        assert_eq!(get_message(&conn, 7, 1).unwrap().text, "v1");
    }

    #[test]
    fn own_edit_refreshes_the_dialog_preview_of_the_last_message() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(
            &mut conn,
            0,
            &[DialogRow {
                last_text: "v1".into(),
                last_id: 1,
                ..dialog(7, "c")
            }],
            false,
        )
        .unwrap();
        save_messages(
            &mut conn,
            &[MessageRow {
                text: "v1".into(),
                ..message(1)
            }],
        )
        .unwrap();

        apply_own_edit(&conn, 7, 1, "v2", &[]).unwrap();

        let row = &load_dialogs(&conn).unwrap()[0];
        assert_eq!(
            row.last_text, "v2",
            "the preview follows the last message right away"
        );
        assert!(row.last_outgoing, "an own edit is always outgoing");
    }

    #[test]
    fn own_edit_of_an_older_message_leaves_the_preview_alone() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(
            &mut conn,
            0,
            &[DialogRow {
                last_text: "later".into(),
                last_id: 5,
                ..dialog(7, "c")
            }],
            false,
        )
        .unwrap();
        save_messages(
            &mut conn,
            &[MessageRow {
                text: "v1".into(),
                ..message(1)
            }],
        )
        .unwrap();

        apply_own_edit(&conn, 7, 1, "v2", &[]).unwrap();

        let row = &load_dialogs(&conn).unwrap()[0];
        assert_eq!(
            row.last_text, "later",
            "an older edit cannot displace a newer preview"
        );
    }

    #[test]
    fn forget_chat_purges_every_per_peer_table() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(1, "a"), dialog(2, "b")], false).unwrap();
        save_messages(
            &mut conn,
            &[
                MessageRow {
                    peer_id: 1,
                    ..message(1)
                },
                MessageRow {
                    peer_id: 2,
                    ..message(1)
                },
            ],
        )
        .unwrap();
        for peer in [1, 2] {
            set_ghost_read(&conn, peer, true).unwrap();
            set_local_pin(&conn, peer, true).unwrap();
            set_local_message_pin(&mut conn, peer, 1, true, 100).unwrap();
            set_ghost_exception(&mut conn, peer, true).unwrap();
            set_ghost_typing_exception(&mut conn, peer, true).unwrap();
            log_read_receipt(&conn, peer, 10, 100).unwrap();
            set_read_outbox(&conn, peer, 12).unwrap();
            note_last_seen(&conn, peer, "offline", 100).unwrap();
            save_revision(&conn, peer, 1, "old", "[]", 100, 200).unwrap();
        }

        forget_chat(&mut conn, 1).unwrap();

        for table in [
            "messages",
            "dialogs",
            "edited_message",
            "read_receipts",
            "outbox_watermarks",
            "last_seen",
            "ghost_exceptions",
            "ghost_typing_exceptions",
            "ghost_read_peers",
            "local_pins",
            "local_message_pins",
        ] {
            let gone: i64 = conn
                .query_row(
                    &format!("SELECT count(*) FROM {table} WHERE peer_id = 1"),
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            let other: i64 = conn
                .query_row(
                    &format!("SELECT count(*) FROM {table} WHERE peer_id = 2"),
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(gone, 0, "{table} must be purged");
            assert!(other > 0, "{table} must not purge another peer");
        }
    }

    #[test]
    fn hard_delete_marks_live_preserved_media_deleted() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(&mut conn, &[message(1), message(2)]).unwrap();
        conn.execute(
            "UPDATE messages SET media_path = '/kept.jpg', deleted_at = 123 WHERE id = 1",
            [],
        )
        .unwrap();

        delete_messages(&mut conn, false, Some(7), &[1, 2]).unwrap();

        let kept = get_message(&conn, 7, 1).unwrap();
        assert!(kept.deleted);
        assert_eq!(
            kept.deleted_at,
            Some(123),
            "the first deletion timestamp wins"
        );
        assert_eq!(kept.media_path.as_deref(), Some("/kept.jpg"));
        assert!(get_message(&conn, 7, 2).is_none());
    }

    #[test]
    fn same_second_receipt_cap_keeps_exactly_the_newest_500_rowids() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        for max_id in 0..600 {
            log_read_receipt(&conn, 7, max_id, 1000).unwrap();
        }

        let receipts = read_receipts(&conn, 7, 1000).unwrap();
        assert_eq!(receipts.len(), 500);
        assert_eq!(receipts.first().unwrap().max_id, 599);
        assert_eq!(receipts.last().unwrap().max_id, 100);
        assert!(
            receipts
                .windows(2)
                .all(|pair| pair[0].max_id > pair[1].max_id)
        );
    }

    #[test]
    fn same_second_revision_cap_keeps_exactly_the_newest_100_rowids() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        for version in 0..105 {
            save_revision(&conn, 7, 1, &format!("v{version}"), "[]", 100, 1000).unwrap();
        }

        let revisions = load_revisions(&conn, 7, 1).unwrap();
        assert_eq!(revisions.len(), 100);
        assert_eq!(revisions.first().unwrap().text, "v104");
        assert_eq!(revisions.last().unwrap().text, "v5");
    }

    #[test]
    fn zero_live_cap_deletes_every_live_row_but_spares_deleted_media() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(&mut conn, &[message(1), message(2)]).unwrap();
        mark_messages_deleted(&mut conn, None, &[1]).unwrap();

        trim_live_messages(&conn, 7, 0).unwrap();

        assert_eq!(ids(&load_messages(&conn, 7, None, 10).unwrap()), [1]);
        assert!(get_message(&conn, 7, 1).unwrap().deleted);
    }

    #[test]
    fn trim_fast_path_spares_rows_and_exempt_span() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let live_ids = |conn: &Connection| -> Vec<i32> {
            conn.prepare("SELECT id FROM messages WHERE peer_id = 7 AND deleted = 0 ORDER BY id")
                .unwrap()
                .query_map([], |row| row.get(0))
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap()
        };
        let cap = 5;

        // Below the cap: the fast path deletes nothing and the anti-delete
        // row (id 1) stays intact. Both entry points take the early exit.
        save_messages(&mut conn, &(1..=3).map(message).collect::<Vec<_>>()).unwrap();
        mark_messages_deleted(&mut conn, None, &[1]).unwrap();
        trim_live_messages(&conn, 7, cap).unwrap();
        trim_live_messages_except(&conn, 7, cap, Some("[2]")).unwrap();
        assert_eq!(live_ids(&conn), [2, 3], "live < cap: nothing trimmed");
        assert!(
            get_message(&conn, 7, 1).unwrap().deleted,
            "anti-delete row survives"
        );

        // Exactly at the cap: still a no-op (count == cap takes the fast path).
        save_messages(&mut conn, &(4..=6).map(message).collect::<Vec<_>>()).unwrap();
        trim_live_messages(&conn, 7, cap).unwrap();
        assert_eq!(
            live_ids(&conn),
            [2, 3, 4, 5, 6],
            "live == cap: nothing trimmed"
        );
        // The _except entry point takes the same at-cap fast path: with live
        // rows exactly at the cap the plain trim deletes nothing, so this one
        // must not either (with or without an exempt span).
        trim_live_messages_except(&conn, 7, cap, Some("[5]")).unwrap();
        assert_eq!(
            live_ids(&conn),
            [2, 3, 4, 5, 6],
            "live == cap: _except trims nothing"
        );

        // Above the cap: exactly the oldest live rows beyond the cap go.
        save_messages(&mut conn, &[message(7), message(8)]).unwrap();
        trim_live_messages(&conn, 7, cap).unwrap();
        assert_eq!(
            live_ids(&conn),
            [4, 5, 6, 7, 8],
            "only the 2 oldest live rows are dropped"
        );
        assert!(
            get_message(&conn, 7, 1).unwrap().deleted,
            "anti-delete row still survives"
        );
        assert!(
            get_message(&conn, 7, 2).is_none(),
            "trimmed live row is gone"
        );
        assert!(
            get_message(&conn, 7, 3).is_none(),
            "trimmed live row is gone"
        );

        // The exempt span is never evicted even when it holds the OLDEST
        // live ids: the budget shrinks by the exempt count and the other
        // rows absorb the trim instead.
        save_messages(&mut conn, &[message(9), message(10), message(11)]).unwrap();
        trim_live_messages_except(&conn, 7, cap, Some("[4,5]")).unwrap();
        assert_eq!(
            live_ids(&conn),
            [4, 5, 9, 10, 11],
            "exempt oldest span and newest others stay"
        );
        assert!(
            get_message(&conn, 7, 6).is_none(),
            "non-exempt oldest rows are trimmed"
        );
        assert!(
            get_message(&conn, 7, 1).unwrap().deleted,
            "anti-delete row untouched throughout"
        );
    }

    /// A cap beyond `i64::MAX` must not wrap negative: on 64-bit the count
    /// always fits, so the fast path keeps the whole live set.
    #[cfg(target_pointer_width = "64")]
    #[test]
    fn a_cap_beyond_i64_never_trims() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(&mut conn, &[message(1), message(2)]).unwrap();

        trim_live_messages(&conn, 7, usize::MAX).unwrap();
        trim_live_messages_except(&conn, 7, usize::MAX, Some("[2]")).unwrap();

        let mut remaining = ids(&load_messages(&conn, 7, None, 10).unwrap());
        remaining.sort_unstable();
        assert_eq!(remaining, [1, 2], "an unbounded cap keeps every live row");
    }

    #[test]
    fn local_pin_of_an_absent_dialog_has_no_durable_side_row() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();

        set_local_pin(&conn, 99, true).unwrap();

        let side_rows: i64 = conn
            .query_row(
                "SELECT count(*) FROM local_pins WHERE peer_id = 99",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(side_rows, 0);
    }

    #[test]
    fn local_pin_side_table_failure_rolls_back_the_dialog_row() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(1, "a")], false).unwrap();
        conn.execute_batch(
            "CREATE TRIGGER fail_local_pin BEFORE INSERT ON local_pins
             BEGIN SELECT RAISE(ABORT, 'pin failpoint'); END;",
        )
        .unwrap();

        assert!(set_local_pin(&conn, 1, true).is_err());
        assert!(!load_dialogs(&conn).unwrap()[0].pinned);
        assert_eq!(load_dialogs(&conn).unwrap()[0].local_pin_order, 0);
    }

    #[test]
    fn dialog_read_errors_fail_closed_instead_of_masking_storage_failure() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        conn.execute_batch("DROP TABLE dialogs").unwrap();

        assert!(
            dialog_is_removed(&conn, 7),
            "an unknown storage state must not trigger network reconcile"
        );
        assert_eq!(
            muted_and_title(&conn, 7),
            (Some(true), None),
            "a read error must not ring"
        );
    }

    #[test]
    fn moving_a_dialog_to_an_occupied_position_keeps_both_peers() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(
            &mut conn,
            0,
            &[dialog(1, "a"), dialog(2, "b"), dialog(3, "c")],
            false,
        )
        .unwrap();

        save_dialogs(&mut conn, 2, &[dialog(1, "a moved")], false).unwrap();

        let one: i64 = conn
            .query_row(
                "SELECT position FROM dialogs WHERE peer_id = 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(one, 2);
        assert!(
            load_dialogs(&conn).unwrap().iter().any(|row| row.id == 3),
            "the position owner must survive"
        );
        assert_eq!(load_dialogs(&conn).unwrap().len(), 3);
    }

    #[test]
    fn checked_read_helpers_distinguish_missing_tables_from_missing_rows() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        assert_eq!(dialog_is_removed_checked(&conn, 7).unwrap(), false);
        assert_eq!(dialog_pin_state(&conn, 7).unwrap(), None);
        assert!(last_seen_checked(&conn, 7).unwrap().is_none());
        assert_eq!(get_message_checked(&conn, 7, 1).unwrap(), None);
        assert_eq!(poll_message_checked(&conn, 42, None).unwrap(), None);
        conn.execute_batch("DROP TABLE dialogs; DROP TABLE last_seen; DROP TABLE messages")
            .unwrap();

        assert!(dialog_is_removed_checked(&conn, 7).is_err());
        assert!(dialog_pin_state(&conn, 7).is_err());
        assert!(muted_and_title_checked(&conn, 7).is_err());
        assert!(last_seen_checked(&conn, 7).is_err());
        assert!(get_message_checked(&conn, 7, 1).is_err());
        assert!(poll_message_checked(&conn, 42, None).is_err());
    }

    #[test]
    fn archive_side_table_failure_rolls_back_the_dialog_row() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(1, "a")], false).unwrap();
        set_ghost_read(&conn, 1, true).unwrap();
        conn.execute_batch(
            "CREATE TRIGGER fail_archive_side_row BEFORE DELETE ON ghost_read_peers
             BEGIN SELECT RAISE(ABORT, 'archive failpoint'); END;",
        )
        .unwrap();

        assert!(archive_chat(&conn, 1).is_err());
        let removed: i64 = conn
            .query_row("SELECT removed FROM dialogs WHERE peer_id = 1", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(removed, 0);
    }

    #[test]
    fn exact_cap_ordering_uses_indexes_without_a_sort_step() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        for (table, sql) in [
            (
                "read_receipts",
                "EXPLAIN QUERY PLAN SELECT max_id, at FROM read_receipts
                 WHERE peer_id = 7 ORDER BY at DESC, rowid DESC LIMIT 500",
            ),
            (
                "edited_message",
                "EXPLAIN QUERY PLAN SELECT text, entities, date, saved_at FROM edited_message
                 WHERE peer_id = 7 AND message_id = 1 ORDER BY saved_at DESC, rowid DESC LIMIT 100",
            ),
        ] {
            let mut statement = conn.prepare(sql).unwrap();
            let plan = statement
                .query_map([], |row| row.get::<_, String>(3))
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap()
                .join("\n");
            assert!(
                !plan.to_uppercase().contains("TEMP B-TREE"),
                "{table} sorts in memory: {plan}"
            );
        }
    }

    #[test]
    fn unfinished_generation_does_not_delete_or_mark_old_dialogs() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(
            &mut conn,
            0,
            &[dialog(1, "a"), dialog(2, "b"), dialog(3, "c")],
            false,
        )
        .unwrap();

        save_dialogs_generation_page(&mut conn, 0, &[dialog(1, "a")], true, false).unwrap();

        let rows = load_dialogs(&conn).unwrap();
        assert_eq!(
            rows.len(),
            3,
            "page 1 must not remove or tombstone the old list"
        );
        let removed: i64 = conn
            .query_row(
                "SELECT count(*) FROM dialogs WHERE removed = 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(removed, 0);
    }

    #[test]
    fn done_reconcile_purges_only_missing_and_compacts_positions() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(
            &mut conn,
            0,
            &[dialog(1, "a"), dialog(2, "b"), dialog(3, "c")],
            false,
        )
        .unwrap();
        set_local_pin(&conn, 2, true).unwrap();
        set_ghost_read(&conn, 3, true).unwrap();
        save_dialogs_generation_page(&mut conn, 0, &[dialog(1, "a")], true, false).unwrap();
        let seen = std::collections::HashSet::from([1_i64]);

        reconcile_dialog_generation(&conn, &seen, true, true).unwrap();

        let rows = load_dialogs(&conn).unwrap();
        assert_eq!(rows.iter().map(|row| row.id).collect::<Vec<_>>(), [1, 2, 3]);
        let removed: Vec<(i64, bool)> = conn
            .prepare("SELECT peer_id, removed FROM dialogs ORDER BY position")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert!(removed.iter().skip(1).all(|(_, removed)| *removed));
        let positions: Vec<i64> = conn
            .prepare("SELECT position FROM dialogs ORDER BY position")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(positions, [0, 1, 2]);
        assert_eq!(positions[0], 0);
        let stale_pins: i64 = conn
            .query_row(
                "SELECT count(*) FROM local_pins WHERE peer_id > 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            stale_pins, 0,
            "removed chats lose their pins and ghost markers"
        );
        let stale_ghost: i64 = conn
            .query_row(
                "SELECT count(*) FROM ghost_read_peers WHERE peer_id > 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(stale_ghost, 0);
    }

    #[test]
    fn reconcile_with_interleaved_removed_rows_does_not_collide() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(
            &mut conn,
            0,
            &[dialog(1, "a"), dialog(2, "b"), dialog(3, "c")],
            false,
        )
        .unwrap();
        // A removed row sorting BETWEEN two live rows used to make the running
        // live count hand a later live row a position already given to the
        // removed row → UNIQUE failure rolled back the whole reconcile.
        mark_dialog_removed(&conn, 2).unwrap();
        let seen = std::collections::HashSet::from([1_i64, 3]);

        reconcile_dialog_generation(&conn, &seen, true, false).unwrap();

        let rows: Vec<(i64, bool, i64)> = conn
            .prepare("SELECT peer_id, removed, position FROM dialogs ORDER BY position")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        // Live rows compact to 0..total_live-1; removed rows sit above them.
        assert_eq!(rows, vec![(1, false, 0), (3, false, 1), (2, true, 2)]);
    }

    #[test]
    fn unchanged_generation_skips_writes_but_refreshes_nullable_fields_and_watermarks() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let mut page = [dialog(1, "a"), dialog(2, "b")];
        page[0].read_inbox_max_id = 8;
        page[0].read_outbox = 9;
        save_dialogs(&mut conn, 0, &page, false).unwrap();
        let before = conn.total_changes();
        page[0].read_inbox_max_id -= 1;
        page[0].read_outbox -= 1;
        save_dialogs_generation_page(&mut conn, 0, &page, false, false).unwrap();
        assert_eq!(conn.total_changes(), before);
        page[0].read_inbox_max_id = 10;
        page[1].last_sender_id = Some(51);
        save_dialogs_generation_page(&mut conn, 0, &page, false, false).unwrap();
        let stored = load_dialogs(&conn).unwrap();
        assert_eq!(
            (stored[0].read_inbox_max_id, stored[0].read_outbox),
            (10, 9)
        );
        assert_eq!(stored[1].last_sender_id, Some(51));
        page[1].last_sender_id = None;
        save_dialogs_generation_page(&mut conn, 0, &page, false, false).unwrap();
        assert_eq!(load_dialogs(&conn).unwrap()[1].last_sender_id, None);
        assert_eq!(conn.total_changes() - before, 3);
    }

    #[test]
    fn reconcile_stages_only_displaced_dialogs_after_one_gap() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let page = [dialog(1, "a"), dialog(2, "b"), dialog(3, "c")];
        save_dialogs(&mut conn, 0, &page, false).unwrap();
        let before = conn.total_changes();
        save_dialog_row(&conn, 10, &page[2], Some(0)).unwrap();
        assert_eq!(conn.total_changes() - before, 1);
        let seen = std::collections::HashSet::from([1, 2, 3]);
        let before = conn.total_changes();
        reconcile_dialog_generation(&conn, &seen, false, false).unwrap();
        // Each seen peer is inserted then cleared. Only peer 3 needs staging.
        assert_eq!(conn.total_changes() - before, 2 * seen.len() as u64 + 2);
        assert_eq!(dialog_position(&conn, 3).unwrap(), Some(2));
    }

    #[test]
    fn reconcile_canonical_order_skips_position_updates() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(
            &mut conn,
            0,
            &[dialog(1, "a"), dialog(2, "b"), dialog(3, "c")],
            false,
        )
        .unwrap();
        mark_dialog_removed(&conn, 3).unwrap();
        // Order is already canonical: live (1@0, 2@1), then removed (3@2).
        conn.execute_batch(
            "CREATE TEMP TRIGGER forbid_position_update
             BEFORE UPDATE OF position ON dialogs
             BEGIN SELECT RAISE(ABORT, 'unexpected position update'); END;",
        )
        .unwrap();

        let seen = std::collections::HashSet::from([1_i64, 2]);
        let before = conn.total_changes();
        reconcile_dialog_generation(&conn, &seen, true, false).unwrap();
        let after = conn.total_changes();
        // Only the 2 _seen_dialogs inserts + 2 _seen_dialogs deletes ran (0 position updates).
        assert_eq!(after - before, 4);

        // Removing the trigger and introducing a gap (deleting row 1) must fall
        // back to the two-phase permutation and compact positions to 0..1.
        conn.execute_batch("DROP TRIGGER temp.forbid_position_update")
            .unwrap();
        let seen_after_delete = std::collections::HashSet::from([2_i64]);
        let before_compact = conn.total_changes();
        reconcile_dialog_generation(&conn, &seen_after_delete, false, false).unwrap();
        let after_compact = conn.total_changes();
        // 1 _seen_dialogs insert + 2 dialog deletes (peers 1 and 3) + 1 _seen_dialogs delete + 2 position updates = 6.
        assert_eq!(after_compact - before_compact, 6);
        let rows: Vec<(i64, i64)> = conn
            .prepare("SELECT peer_id, position FROM dialogs ORDER BY position")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(rows, vec![(2, 0)]);
    }

    #[test]
    fn generation_page_does_not_clobber_live_unread_and_preview() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(1, "a")], false).unwrap();
        // A live message arrives while a background page is in flight.
        bump_unread(&conn, 1, 1).unwrap();
        assert_eq!(load_dialogs(&conn).unwrap()[0].unread, 4);

        // The stale page (fetched before the bump) reports unread=0 and an old
        // preview; committing it must not wipe the live counter/preview.
        let mut stale = dialog(1, "a");
        stale.unread = 0;
        stale.last_text = "old".into();
        save_dialogs_generation_page(&mut conn, 0, &[stale], false, false).unwrap();

        let row = &load_dialogs(&conn).unwrap()[0];
        assert_eq!(row.unread, 4, "live unread survives a stale page");
        assert_ne!(row.last_text, "old", "live preview survives a stale page");
    }

    #[test]
    fn done_without_retention_deletes_missing_dialogs_and_side_rows() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(1, "a"), dialog(2, "b")], false).unwrap();
        save_messages(
            &mut conn,
            &[
                MessageRow {
                    peer_id: 1,
                    ..message(10)
                },
                MessageRow {
                    peer_id: 2,
                    ..message(11)
                },
            ],
        )
        .unwrap();
        set_local_pin(&conn, 2, true).unwrap();
        set_ghost_read(&conn, 2, true).unwrap();
        set_local_message_pin(&mut conn, 1, 10, true, 100).unwrap();
        set_local_message_pin(&mut conn, 2, 11, true, 100).unwrap();
        let seen = std::collections::HashSet::from([1_i64]);

        reconcile_dialog_generation(&conn, &seen, false, false).unwrap();

        let rows = load_dialogs(&conn).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, 1);
        let pins: i64 = conn
            .query_row("SELECT count(*) FROM local_pins", [], |row| row.get(0))
            .unwrap();
        assert_eq!(pins, 0);
        let ghosts: i64 = conn
            .query_row("SELECT count(*) FROM ghost_read_peers", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(ghosts, 0);
        assert!(list_local_message_pins(&conn, 2).unwrap().is_empty());
        assert_eq!(list_local_message_pins(&conn, 1).unwrap().len(), 1);
    }

    #[test]
    fn message_read_at_and_v26_fields_roundtrip() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let row = MessageRow {
            comments: true,
            replies_count: 17,
            invert_media: true,
            reactions: vec![Reaction {
                emoji: "👍".into(),
                count: 2,
                mine: true,
                recent: vec![ReactionPeer {
                    peer_id: 42,
                    date: 1_700_000_123,
                }],
            }],
            ..message(10)
        };
        save_messages(&mut conn, std::slice::from_ref(&row)).unwrap();
        let loaded = get_message(&conn, 7, 10).unwrap();
        assert!(loaded.comments);
        assert_eq!(loaded.replies_count, 17);
        assert!(loaded.invert_media);
        assert_eq!(
            loaded.reactions[0].recent,
            vec![ReactionPeer {
                peer_id: 42,
                date: 1_700_000_123
            }]
        );

        assert_eq!(message_read_at(&conn, 7, 10).unwrap(), None);
        log_read_receipt(&conn, 7, 10, 500).unwrap();
        log_read_receipt(&conn, 7, 12, 600).unwrap();
        assert_eq!(message_read_at(&conn, 7, 10).unwrap(), Some(500));
        assert_eq!(message_read_at(&conn, 7, 11).unwrap(), Some(600));
        assert_eq!(message_read_at(&conn, 7, 13).unwrap(), None);
    }

    #[test]
    fn rich_content_persists_in_history_and_is_removed_by_a_plain_edit() {
        use crate::rich_message::{RichBlockStyle, RichInline, RichMessage, RichMessageBlock};

        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let mut row = message(3);
        row.rich_content = Some(RichMessage {
            rtl: false,
            partial: None,
            blocks: vec![RichMessageBlock::Text {
                style: RichBlockStyle::Heading,
                content: vec![RichInline::Text {
                    text: "Заголовок".into(),
                    entities: vec![],
                }],
            }],
        });
        save_messages(&mut conn, std::slice::from_ref(&row)).unwrap();
        assert_eq!(
            load_messages(&conn, row.peer_id, None, 2).unwrap()[0].rich_content,
            row.rich_content
        );

        row.edited = true;
        row.rich_content = None;
        save_messages(&mut conn, std::slice::from_ref(&row)).unwrap();
        assert!(
            get_message_checked(&conn, row.peer_id, row.id)
                .unwrap()
                .unwrap()
                .rich_content
                .is_none()
        );
    }

    #[test]
    fn local_message_pin_list_order_idempotency_and_clear() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(
            &mut conn,
            &[
                message(1),
                message(2),
                message(3),
                MessageRow {
                    peer_id: 8,
                    ..message(1)
                },
            ],
        )
        .unwrap();

        set_local_message_pin(&mut conn, 7, 1, true, 100).unwrap();
        set_local_message_pin(&mut conn, 7, 2, true, 200).unwrap();
        set_local_message_pin(&mut conn, 7, 3, true, 200).unwrap();
        set_local_message_pin(&mut conn, 8, 1, true, 150).unwrap();

        // Repeat pin is idempotent and preserves the first pinned_at.
        set_local_message_pin(&mut conn, 7, 1, true, 999).unwrap();

        let pins = list_local_message_pins(&conn, 7).unwrap();
        let summary: Vec<(i32, i64, Option<i32>)> = pins
            .iter()
            .map(|p| (p.message_id, p.pinned_at, p.message.as_ref().map(|m| m.id)))
            .collect();
        assert_eq!(
            summary,
            vec![(3, 200, Some(3)), (2, 200, Some(2)), (1, 100, Some(1))]
        );

        // Unpin removes the row; repeating unpin on absent row succeeds.
        set_local_message_pin(&mut conn, 7, 2, false, 300).unwrap();
        set_local_message_pin(&mut conn, 7, 2, false, 301).unwrap();
        set_local_message_pin(&mut conn, 7, 999, false, 302).unwrap();
        let remaining: Vec<i32> = list_local_message_pins(&conn, 7)
            .unwrap()
            .into_iter()
            .map(|p| p.message_id)
            .collect();
        assert_eq!(remaining, vec![3, 1]);

        // Clearing one peer leaves other peers' pins untouched.
        clear_local_message_pins(&conn, 7).unwrap();
        assert!(list_local_message_pins(&conn, 7).unwrap().is_empty());
        assert_eq!(list_local_message_pins(&conn, 8).unwrap().len(), 1);
    }

    #[test]
    fn local_message_pin_rejects_unpinnable_messages() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(
            &mut conn,
            &[
                message(1),
                MessageRow {
                    deleted: true,
                    ..message(2)
                },
                MessageRow {
                    ephemeral: true,
                    ..message(3)
                },
                MessageRow {
                    kind: "service".into(),
                    ..message(4)
                },
                MessageRow {
                    peer_id: 9,
                    ..message(5)
                },
            ],
        )
        .unwrap();

        let bad_id = set_local_message_pin(&mut conn, 7, 0, true, 100).unwrap_err();
        assert_eq!(bad_id.code, "INVALID_INPUT");
        let neg_id = set_local_message_pin(&mut conn, 7, -5, true, 100).unwrap_err();
        assert_eq!(neg_id.code, "INVALID_INPUT");

        for id in [2, 3, 4, 5, 999] {
            let err = set_local_message_pin(&mut conn, 7, id, true, 100).unwrap_err();
            assert_eq!(err.code, "MESSAGE_UNPINNABLE", "id={id}");
        }
        assert!(list_local_message_pins(&conn, 7).unwrap().is_empty());
    }

    #[test]
    fn local_message_pin_survives_trim_history_eviction_with_none_message() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(&mut conn, &[message(1), message(2), message(3)]).unwrap();
        set_local_message_pin(&mut conn, 7, 1, true, 100).unwrap();
        set_local_message_pin(&mut conn, 7, 3, true, 200).unwrap();

        // Cache eviction trims older live messages (1 and 2) but must NOT drop pins.
        trim_live_messages(&conn, 7, 1).unwrap();
        assert!(get_message_checked(&conn, 7, 1).unwrap().is_none());

        let pins = list_local_message_pins(&conn, 7).unwrap();
        assert_eq!(pins.len(), 2);
        assert_eq!(pins[0].message_id, 3);
        assert_eq!(pins[0].message.as_ref().map(|m| m.id), Some(3));
        assert_eq!(pins[1].message_id, 1);
        assert_eq!(pins[1].message, None);

        // Once refetched into cache, the pin resolves to Some(message) again.
        save_messages(&mut conn, &[message(1)]).unwrap();
        let pins = list_local_message_pins(&conn, 7).unwrap();
        assert_eq!(pins[1].message.as_ref().map(|m| m.id), Some(1));
    }

    #[test]
    fn local_message_pin_removed_on_confirmed_deletion_and_forget_chat() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let channel = CHANNEL_ID_CEILING - 10;
        save_messages(
            &mut conn,
            &[
                message(1),
                message(2),
                message(3),
                message(4),
                message(5),
                MessageRow {
                    peer_id: 8,
                    ..message(10)
                },
                MessageRow {
                    peer_id: channel,
                    ..message(1)
                },
                MessageRow {
                    peer_id: channel,
                    ..message(2)
                },
            ],
        )
        .unwrap();

        // Pin messages in peer 7 (account-wide), peer 8 (account-wide), and channel.
        for id in [1, 2, 3, 4, 5] {
            set_local_message_pin(&mut conn, 7, id, true, 100 + i64::from(id)).unwrap();
        }
        set_local_message_pin(&mut conn, 8, 10, true, 200).unwrap();
        set_local_message_pin(&mut conn, channel, 1, true, 300).unwrap();
        set_local_message_pin(&mut conn, channel, 2, true, 301).unwrap();

        // 1. Confirmed non-channel deletion (save=false) removes id 1 from peer 7, not channel id 1.
        delete_messages(&mut conn, false, None, &[1]).unwrap();
        assert_eq!(
            list_local_message_pins(&conn, channel)
                .unwrap()
                .iter()
                .map(|p| p.message_id)
                .collect::<Vec<_>>(),
            vec![2, 1]
        );

        // 2. Confirmed channel deletion (save=false and save=true) removes channel pins.
        delete_messages(&mut conn, false, Some(channel), &[1]).unwrap();
        delete_messages(&mut conn, true, Some(channel), &[2]).unwrap();
        assert!(list_local_message_pins(&conn, channel).unwrap().is_empty());

        // 3. Confirmed non-channel deletion with anti-delete (save=true) removes id 2.
        delete_messages(&mut conn, true, None, &[2]).unwrap();

        // 4. History reconcile confirmed deletion removes absent id 3 (even if previously evicted)
        // and absent id 4 (with save=true), while keeping returned id 5.
        trim_live_messages(&conn, 7, 2).unwrap(); // evicts 3 from cache; 4 and 5 stay
        sync_history_page(&mut conn, true, 7, Some(6), 10, &[message(5)]).unwrap();
        let remaining: Vec<i32> = list_local_message_pins(&conn, 7)
            .unwrap()
            .into_iter()
            .map(|p| p.message_id)
            .collect();
        assert_eq!(remaining, vec![5]);

        // 5. forget_chat removes remaining pins for peer 7 while keeping peer 8 intact.
        forget_chat(&mut conn, 7).unwrap();
        assert!(list_local_message_pins(&conn, 7).unwrap().is_empty());
        assert_eq!(list_local_message_pins(&conn, 8).unwrap().len(), 1);
    }

    #[test]
    fn update_local_channel_sync_uses_current_db_last_msg_id_without_double_counting() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        let peer_id = -1001234567890i64;
        upsert_local_channel(
            &conn,
            &LocalChannelRow {
                peer_id,
                access_hash: 111,
                username: "testchan".into(),
                title: "Test".into(),
                photo_id: None,
                last_msg_id: 0,
                unread_count: 0,
                last_text: String::new(),
                last_date: 0,
                added_at: 1,
                subscription_id: String::new(),
                read_through_id: 0,
            },
        )
        .unwrap();

        // Initial seed when last_msg_id == 0 sets watermark without incrementing unread.
        let delta0 = update_local_channel_sync_in_tx(
            &conn,
            peer_id,
            None,
            None,
            &[8, 9, 10],
            "hello",
            100,
            true,
        )
        .unwrap();
        assert_eq!(delta0, 0);
        let row = list_local_channels(&conn).unwrap().pop().unwrap();
        assert_eq!(row.last_msg_id, 10);
        assert_eq!(row.unread_count, 0);
        assert_eq!(row.last_text, "hello");

        // Poll 1 sees 11 and 12.
        let delta1 = update_local_channel_sync_in_tx(
            &conn,
            peer_id,
            Some(222),
            None,
            &[10, 11, 12],
            "newer",
            200,
            true,
        )
        .unwrap();
        assert_eq!(delta1, 2);

        // Overlapping/repeated poll with the same IDs (plus duplicates) must compute
        // delta against current DB last_msg_id (12) and never double-increment.
        let delta_dup = update_local_channel_sync_in_tx(
            &conn,
            peer_id,
            None,
            None,
            &[10, 11, 12, 12],
            "",
            200,
            true,
        )
        .unwrap();
        assert_eq!(delta_dup, 0);

        // Poll 2 overlaps 11, 12 and adds 13: only 13 counts (+1).
        let delta2 = update_local_channel_sync_in_tx(
            &conn,
            peer_id,
            None,
            None,
            &[11, 12, 13],
            "newest",
            300,
            true,
        )
        .unwrap();
        assert_eq!(delta2, 1);

        let row = list_local_channels(&conn).unwrap().pop().unwrap();
        assert_eq!(row.access_hash, 222);
        assert_eq!(row.last_msg_id, 13);
        assert_eq!(row.unread_count, 3);
        assert_eq!(row.last_text, "newest");
        assert_eq!(row.last_date, 300);
    }

    #[test]
    fn update_local_channel_sync_partial_preserves_watermark_and_deduplicates_unread() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        let peer_id = -1009876543210i64;
        upsert_local_channel(
            &conn,
            &LocalChannelRow {
                peer_id,
                access_hash: 111,
                username: "partialchan".into(),
                title: "Partial".into(),
                photo_id: None,
                last_msg_id: 10,
                unread_count: 0,
                last_text: "seed".into(),
                last_date: 100,
                added_at: 1,
                subscription_id: String::new(),
                read_through_id: 10,
            },
        )
        .unwrap();

        // Cycle 1 hits catch-up limit before closing the gap: watermark stays 10,
        // access_hash stays 111, unread adds [15, 16] (+2), preview advances.
        let d1 = update_local_channel_sync_in_tx(
            &conn,
            peer_id,
            Some(222),
            None,
            &[15, 16],
            "m16",
            200,
            false,
        )
        .unwrap();
        assert_eq!(d1, 2);
        save_messages_inner(
            &conn,
            &[
                MessageRow {
                    peer_id,
                    ..message(15)
                },
                MessageRow {
                    peer_id,
                    ..message(16)
                },
            ],
        )
        .unwrap();

        let row = list_local_channels(&conn).unwrap().pop().unwrap();
        assert_eq!(row.last_msg_id, 10);
        assert_eq!(row.access_hash, 111);
        assert_eq!(row.unread_count, 2);
        assert_eq!(row.last_text, "m16");
        assert_eq!(row.last_date, 200);

        // Cycle 2 overlaps 15, 16 (already saved in messages) and adds 14, 17, still incomplete.
        let d2 = update_local_channel_sync_in_tx(
            &conn,
            peer_id,
            Some(222),
            None,
            &[14, 15, 16, 17],
            "m17",
            250,
            false,
        )
        .unwrap();
        assert_eq!(d2, 2);
        save_messages_inner(
            &conn,
            &[
                MessageRow {
                    peer_id,
                    ..message(14)
                },
                MessageRow {
                    peer_id,
                    ..message(17)
                },
            ],
        )
        .unwrap();

        let row = list_local_channels(&conn).unwrap().pop().unwrap();
        assert_eq!(row.last_msg_id, 10);
        assert_eq!(row.unread_count, 4);
        assert_eq!(row.last_text, "m17");
        assert_eq!(row.last_date, 250);

        // Final cycle closes the gap down to 11..13 (plus overlapping 14..17):
        // only 11, 12, 13 count (+3), and last_msg_id advances to 17.
        let d3 = update_local_channel_sync_in_tx(
            &conn,
            peer_id,
            Some(222),
            None,
            &[11, 12, 13, 14, 15, 16, 17],
            "m17",
            250,
            true,
        )
        .unwrap();
        assert_eq!(d3, 3);
        let row = list_local_channels(&conn).unwrap().pop().unwrap();
        assert_eq!(row.access_hash, 222);
        assert_eq!(row.last_msg_id, 17);
        assert_eq!(row.unread_count, 7);
    }

    #[test]
    fn update_local_channel_sync_counts_first_post_after_empty_initial_sync() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        let peer_id = -1001122334455i64;
        upsert_local_channel(
            &conn,
            &LocalChannelRow {
                peer_id,
                access_hash: 7,
                username: "emptychan".into(),
                title: "Empty".into(),
                photo_id: None,
                last_msg_id: 0,
                unread_count: 0,
                last_text: String::new(),
                last_date: 0,
                added_at: 1,
                subscription_id: String::new(),
                read_through_id: 0,
            },
        )
        .unwrap();

        // Initial sync sees an empty channel: marks initial_synced = 1 with 0 unread.
        let d0 =
            update_local_channel_sync_in_tx(&conn, peer_id, None, None, &[], "", 0, true).unwrap();
        assert_eq!(d0, 0);

        // Next sync sees the very first post (id=1): must count as +1 unread.
        let d1 = update_local_channel_sync_in_tx(
            &conn,
            peer_id,
            None,
            None,
            &[1],
            "first post",
            500,
            true,
        )
        .unwrap();
        assert_eq!(d1, 1);
        let row = list_local_channels(&conn).unwrap().pop().unwrap();
        assert_eq!(row.last_msg_id, 1);
        assert_eq!(row.unread_count, 1);
        assert_eq!(row.last_text, "first post");
    }

    #[test]
    fn storage_recheck_local_preview_ignores_rejected_heads() {
        for keep_deleted in [false, true] {
            let db = store::open(":memory:").unwrap();
            let conn = db.lock().unwrap();
            let peer_id = -1005544332211i64;
            let channel = LocalChannelRow {
                peer_id,
                access_hash: 9,
                username: "news".into(),
                title: "News".into(),
                photo_id: None,
                last_msg_id: 10,
                unread_count: 0,
                last_text: "alive".into(),
                last_date: 1010,
                added_at: 1,
                subscription_id: String::new(),
                read_through_id: 10,
            };
            upsert_local_channel(&conn, &channel).unwrap();
            let live = MessageRow {
                peer_id,
                text: "alive".into(),
                ..message(10)
            };
            let removed = MessageRow {
                peer_id,
                text: "original".into(),
                ..message(11)
            };
            save_messages_inner(&conn, &[live.clone(), removed]).unwrap();
            reconcile_local_channel_deleted_in_tx(
                &conn,
                peer_id,
                11,
                &history_snapshot(&conn, peer_id, None).unwrap(),
                &Default::default(),
                keep_deleted,
                123,
            )
            .unwrap();
            let stale = MessageRow {
                peer_id,
                text: "deleted".into(),
                ..message(11)
            };
            let rows = [stale, live];
            for complete in [false, true] {
                let delta =
                    save_local_channel_page_in_tx(&conn, peer_id, None, None, &rows, complete)
                        .unwrap();
                let row = list_local_channels(&conn).unwrap().pop().unwrap();
                assert_eq!(delta, 0);
                assert_eq!(row.last_msg_id, if complete { 11 } else { 10 });
                assert_eq!(row.last_text, "alive");
                assert_eq!(row.last_date, 1010);
                let saved = get_message(&conn, peer_id, 11);
                if keep_deleted {
                    let saved = saved.unwrap();
                    assert!(saved.deleted);
                    assert_eq!(saved.text, "original");
                } else {
                    assert!(saved.is_none());
                }
            }
        }
    }

    #[test]
    fn local_channel_refresh_rejects_same_second_resubscription() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let mut row = local_channel_fixture(&conn);
        assert!(remove_local_channel_subscription(&conn, row.peer_id, &row.subscription_id).unwrap());
        row.last_msg_id = 0;
        row.last_date = 0;
        row.last_text.clear();
        upsert_local_channel(&conn, &row).unwrap();
        let pending = list_local_channels(&conn).unwrap().pop().unwrap();
        assert_ne!(pending.subscription_id, row.subscription_id);
        assert!(
            local_channel_refresh_snapshot(&conn, &pending)
                .unwrap()
                .is_some()
        );

        // Repeating Add on an existing subscription must keep its refresh valid.
        upsert_local_channel(&conn, &row).unwrap();
        assert!(local_channel_refresh_is_current(&conn, &pending).unwrap());

        // The first fetch is still pending. All visible fields, including
        // second-resolution added_at and the zero watermark, are identical.
        assert!(remove_local_channel_subscription(&conn, row.peer_id, &pending.subscription_id).unwrap());
        upsert_local_channel(&conn, &row).unwrap();
        let fresh = list_local_channels(&conn).unwrap().pop().unwrap();
        assert_ne!(fresh.subscription_id, pending.subscription_id);
        assert_eq!(pending.added_at, fresh.added_at);
        assert_eq!(pending.username, fresh.username);
        assert_eq!(pending.last_msg_id, fresh.last_msg_id);
        let tx = conn.transaction().unwrap();
        assert!(!local_channel_refresh_is_current(&tx, &pending).unwrap());
        assert!(
            local_channel_refresh_snapshot(&tx, &pending)
                .unwrap()
                .is_none()
        );
        assert!(
            local_channel_refresh_snapshot(&tx, &fresh)
                .unwrap()
                .is_some()
        );
        let stale_page = [MessageRow {
            peer_id: row.peer_id,
            ..message(11)
        }];
        let applied = if local_channel_refresh_is_current(&tx, &pending).unwrap() {
            save_local_channel_page_in_tx(&tx, row.peer_id, None, None, &stale_page, true).unwrap();
            true
        } else {
            false
        };
        assert!(!applied);
        tx.commit().unwrap();
        let saved = list_local_channels(&conn).unwrap().pop().unwrap();
        assert_eq!(saved.last_msg_id, 0);
        assert_eq!(saved.unread_count, 0);
        assert!(get_message(&conn, row.peer_id, 11).is_none());
    }

    #[test]
    fn delayed_local_removal_preserves_readded_channel_and_unread_ids() {
        for legacy in [false, true] {
            let db = store::open(":memory:").unwrap();
            let conn = db.lock().unwrap();
            let channel = local_channel_fixture(&conn);
            let peer_id = channel.peer_id;
            if legacy {
                conn.execute("UPDATE local_channels SET subscription_id = X''", []).unwrap();
            }
            let pending = list_local_channels(&conn).unwrap().pop().unwrap();
            let remove = |row: &LocalChannelRow| {
                remove_local_channel_subscription(&conn, row.peer_id, &row.subscription_id).unwrap()
            };
            assert!(remove(&pending));
            upsert_local_channel(&conn, &channel).unwrap();
            update_local_channel_sync_in_tx(&conn, peer_id, None, None, &[11], "post", 110, false)
                .unwrap();
            let fresh = list_local_channels(&conn).unwrap().pop().unwrap();
            assert_ne!(pending.subscription_id, fresh.subscription_id);
            assert!(!remove(&pending));
            assert_eq!(list_local_channels(&conn).unwrap(), vec![fresh.clone()]);
            assert_eq!(tracked_ids_before(&conn, peer_id, None).unwrap(), vec![11]);
            assert!(remove(&fresh));
            assert!(!remove(&fresh));
            assert!(list_local_channels(&conn).unwrap().is_empty());
            assert!(tracked_ids_before(&conn, peer_id, None).unwrap().is_empty());
        }
    }

    #[test]
    fn joined_channel_cleanup_preserves_a_readded_local_subscription() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        let channel = local_channel_fixture(&conn);
        let old_subscription = local_channel_subscription_id(&conn, channel.peer_id)
            .unwrap()
            .unwrap();

        assert!(remove_local_channel_subscription(&conn, channel.peer_id, &channel.subscription_id).unwrap());
        upsert_local_channel(&conn, &channel).unwrap();
        update_local_channel_sync_in_tx(
            &conn,
            channel.peer_id,
            None,
            None,
            &[11],
            "new subscription post",
            200,
            true,
        )
        .unwrap();
        let new_subscription = local_channel_subscription_id(&conn, channel.peer_id)
            .unwrap()
            .unwrap();
        assert_ne!(old_subscription, new_subscription);

        assert!(!remove_local_channel_subscription(&conn, channel.peer_id, &old_subscription)
            .unwrap());
        let current = list_local_channels(&conn).unwrap().pop().unwrap();
        assert_eq!(current.unread_count, 1);
        assert_eq!(
            local_channel_subscription_id(&conn, channel.peer_id)
                .unwrap()
                .unwrap(),
            new_subscription
        );
        assert_eq!(
            conn.query_row(
                "SELECT message_id FROM local_channel_unread WHERE peer_id = ?1",
                [channel.peer_id],
                |row| row.get::<_, i32>(0),
            )
            .unwrap(),
            11
        );

        assert!(remove_local_channel_subscription(&conn, channel.peer_id, &new_subscription)
            .unwrap());
        assert!(list_local_channels(&conn).unwrap().is_empty());
        assert!(local_channel_subscription_id(&conn, channel.peer_id)
            .unwrap()
            .is_none());
    }

    #[test]
    fn local_channel_refresh_protects_late_posts_and_skips_removed_subscriptions() {
        for save in [false, true] {
            let db = store::open(":memory:").unwrap();
            let conn = db.lock().unwrap();
            let peer_id = -1005544332211i64;
            let channel = LocalChannelRow {
                peer_id,
                access_hash: 9,
                username: "latenews".into(),
                title: "Late news".into(),
                photo_id: None,
                last_msg_id: 10,
                unread_count: 0,
                last_text: String::new(),
                last_date: 300,
                added_at: 1,
                subscription_id: String::new(),
                read_through_id: 10,
            };
            upsert_local_channel(&conn, &channel).unwrap();
            save_messages_inner(
                &conn,
                &[MessageRow {
                    peer_id,
                    ..message(11)
                }],
            )
            .unwrap();
            save_translation(&conn, peer_id, 11, "ru", "google", "пост", &[], 100).unwrap();
            let snapshot = local_channel_snapshot(&conn, &channel).unwrap().unwrap();
            save_messages_inner(
                &conn,
                &[MessageRow {
                    peer_id,
                    ..message(12)
                }],
            )
            .unwrap();
            let changed = reconcile_local_channel_deleted_in_tx(
                &conn,
                peer_id,
                1,
                &snapshot,
                &Default::default(),
                save,
                123,
            )
            .unwrap();
            assert_eq!(changed, 1);
            assert!(!get_message(&conn, peer_id, 12).unwrap().deleted);
            if !save {
                assert!(
                    cached_translation(&conn, peer_id, 11, "ru", "google")
                        .unwrap()
                        .is_none()
                );
            }
            let delta = update_local_channel_sync_in_tx(
                &conn,
                peer_id,
                None,
                None,
                &[11, 12, 13, 13],
                "latest",
                501,
                false,
            )
            .unwrap();
            assert_eq!(delta, 1);
            let current = list_local_channels(&conn).unwrap().pop().unwrap();
            assert!(remove_local_channel_subscription(&conn, peer_id, &current.subscription_id).unwrap());
            assert_eq!(local_channel_snapshot(&conn, &channel).unwrap(), None);
        }
    }

    #[test]
    fn reconcile_local_channel_deleted_respects_save_deleted_and_preserves_anti_delete_rows() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        let peer_id = -1005544332211i64;
        upsert_local_channel(
            &conn,
            &LocalChannelRow {
                peer_id,
                access_hash: 9,
                username: "delchan".into(),
                title: "DelChan".into(),
                photo_id: None,
                last_msg_id: 12,
                unread_count: 0,
                last_text: "p12".into(),
                last_date: 300,
                added_at: 1,
                subscription_id: String::new(),
                read_through_id: 12,
            },
        )
        .unwrap();
        save_messages_inner(
            &conn,
            &[
                MessageRow {
                    peer_id,
                    id: 9,
                    date: 90,
                    text: "already deleted".into(),
                    deleted: true,
                    deleted_at: Some(95),
                    ..message(9)
                },
                MessageRow {
                    peer_id,
                    id: 10,
                    date: 100,
                    text: "p10".into(),
                    ..message(10)
                },
                MessageRow {
                    peer_id,
                    id: 11,
                    date: 200,
                    text: "p11".into(),
                    ..message(11)
                },
                MessageRow {
                    peer_id,
                    id: 12,
                    date: 300,
                    text: "p12".into(),
                    ..message(12)
                },
            ],
        )
        .unwrap();

        // save_deleted = true: missing post 12 is marked deleted = 1 and preview falls back to p11.
        let present1: std::collections::HashSet<i32> = [10, 11].into_iter().collect();
        let snapshot = history_snapshot(&conn, peer_id, None).unwrap();
        let changed1 = reconcile_local_channel_deleted_in_tx(
            &conn, peer_id, 10, &snapshot, &present1, true, 999,
        )
        .unwrap();
        assert_eq!(changed1, 1);
        let rows1 = load_messages(&conn, peer_id, None, 20).unwrap();
        let m12 = rows1.iter().find(|m| m.id == 12).unwrap();
        assert!(m12.deleted);
        assert_eq!(m12.deleted_at, Some(999));
        let ch1 = list_local_channels(&conn).unwrap().pop().unwrap();
        assert_eq!(ch1.last_text, "p11");

        // save_deleted = false: missing live post 11 is hard-deleted, but existing deleted=1 rows (9 and 12) remain intact.
        let present2: std::collections::HashSet<i32> = [10].into_iter().collect();
        let snapshot = HistorySnapshot {
            live_ids: vec![9, 10, 11, 12],
            ..Default::default()
        };
        let changed2 = reconcile_local_channel_deleted_in_tx(
            &conn, peer_id, 1, &snapshot, &present2, false, 1000,
        )
        .unwrap();
        assert_eq!(changed2, 1);
        let rows2 = load_messages(&conn, peer_id, None, 20).unwrap();
        assert!(rows2.iter().any(|m| m.id == 9 && m.deleted));
        assert!(rows2.iter().any(|m| m.id == 10 && !m.deleted));
        assert!(!rows2.iter().any(|m| m.id == 11));
        assert!(rows2.iter().any(|m| m.id == 12 && m.deleted));
    }

    #[test]
    fn list_local_channels_and_feed_deduplicate_joined_channels() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let joined_archived = -100777888999i64;
        let pure_local = -100777888998i64;
        save_dialogs(
            &mut conn,
            0,
            &[DialogRow {
                kind: "channel".into(),
                archived: true,
                ..dialog(joined_archived, "Joined Archived")
            }],
            false,
        )
        .unwrap();
        upsert_local_channel(
            &conn,
            &LocalChannelRow {
                peer_id: joined_archived,
                access_hash: 1,
                username: "joined".into(),
                title: "Joined Archived".into(),
                photo_id: None,
                last_msg_id: 10,
                unread_count: 5,
                last_text: "hi".into(),
                last_date: 100,
                added_at: 1,
                subscription_id: String::new(),
                read_through_id: 10,
            },
        )
        .unwrap();
        upsert_local_channel(
            &conn,
            &LocalChannelRow {
                peer_id: pure_local,
                access_hash: 2,
                username: "localonly".into(),
                title: "Local Only".into(),
                photo_id: None,
                last_msg_id: 10,
                unread_count: 2,
                last_text: "local".into(),
                last_date: 200,
                added_at: 2,
                subscription_id: String::new(),
                read_through_id: 10,
            },
        )
        .unwrap();
        save_messages(
            &mut conn,
            &[
                MessageRow {
                    peer_id: joined_archived,
                    id: 10,
                    date: 100,
                    text: "archived post".into(),
                    ..message(10)
                },
                MessageRow {
                    peer_id: pure_local,
                    id: 10,
                    date: 200,
                    text: "local post".into(),
                    ..message(10)
                },
            ],
        )
        .unwrap();

        let locals = list_local_channels(&conn).unwrap();
        assert_eq!(locals.len(), 1);
        assert_eq!(locals[0].peer_id, pure_local);

        let feed = load_channel_feed(&conn, 20, None, None, None, None, false).unwrap();
        assert_eq!(feed.len(), 1);
        assert_eq!(feed[0].peer_id, pure_local);
        assert!(feed[0].is_local);
    }

    #[test]
    fn v53_preview_migration_masks_old_projections_and_preserves_unmatched_data() {
        for version in [51, 52] {
            let db = store::open(":memory:").unwrap();
            let mut conn = db.lock().unwrap();
            let secret = "🎲 code W3CODE";
            let entities = vec![Entity {
                kind: "spoiler".into(), offset: 8, length: 6, target: None,
            }];
            let cid = local_channel_fixture(&conn).peer_id;
            save_messages(&mut conn, &[
                MessageRow { text: secret.into(), entities: entities.clone(), ..message(4) },
                MessageRow { peer_id: cid, text: secret.into(), entities: entities.clone(), ..message(4) },
                MessageRow { peer_id: 77, text: "trusted public".into(), ..message(5) },
            ]).unwrap();
            save_dialogs(&mut conn, 0, &[
                DialogRow { last_id: 4, last_date: 1004, last_text: secret.into(), ..dialog(7, "Known") },
                DialogRow { last_id: 5, last_date: 1005, last_text: "legacy unmatched".into(), unread: 9, ..dialog(8, "Sparse") },
                DialogRow { last_id: 5, last_date: 1005, last_text: "trusted public".into(), ..dialog(77, "Public") },
            ], false).unwrap();
            conn.execute("UPDATE local_channels SET last_msg_id = 99, last_date = 1004, last_text = ?2 WHERE peer_id = ?1",
                params![cid, secret]).unwrap();
            conn.execute_batch("ALTER TABLE dialogs DROP COLUMN preview_unverified;
                                ALTER TABLE local_channels DROP COLUMN preview_unverified;").unwrap();
            if version == 51 {
                conn.execute_batch("ALTER TABLE messages DROP COLUMN todo_json;").unwrap();
            }
            conn.pragma_update(None, "user_version", version).unwrap();
            store::migrate(&mut conn).unwrap();
            let projected = load_dialogs(&conn).unwrap();
            let at = |peer| projected.iter().find(|row| row.id == peer).unwrap();
            assert_eq!(at(7).last_text, "🎲 code ••••••");
            assert_eq!(at(8).last_text, "Сообщение");
            assert_eq!((at(8).last_id, at(8).unread), (5, 9));
            assert_eq!(at(77).last_text, "trusted public");
            let cached = list_local_channels(&conn).unwrap();
            let ch = cached.iter().find(|row| row.peer_id == cid).unwrap();
            assert_eq!(ch.last_text, "🎲 code ••••••");
            assert_eq!(ch.last_msg_id, 99);
            let raw: String = conn.query_row("SELECT last_text FROM dialogs WHERE peer_id = 8", [], |row| row.get(0)).unwrap();
            assert_eq!(raw, "legacy unmatched");
            assert_eq!(get_message(&conn, 7, 4).unwrap().text, secret);
            save_dialogs(&mut conn, 0, &[
                DialogRow { last_id: 5, last_date: 1005, last_text: "legacy unmatched".into(), unread: 9, ..dialog(8, "Sparse") },
            ], false).unwrap();
            assert_eq!(load_dialogs(&conn).unwrap().iter().find(|row| row.id == 8).unwrap().last_text,
                       "legacy unmatched");
        }
    }

    #[test]
    fn malformed_cached_entities_cannot_unmask_quote_or_channel_preview() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let cid = local_channel_fixture(&conn).peer_id;
        save_messages(&mut conn, &[MessageRow {
            peer_id: cid, text: "sealed SECRET".into(), ..message(1)
        }]).unwrap();
        conn.execute("UPDATE messages SET entities = '[' WHERE peer_id = ?1", [cid]).unwrap();
        let quotes = load_quote_previews(&conn, cid, &[1]).unwrap();
        assert_eq!(quotes[0].text, "Сообщение");
        refresh_local_channel_preview(&conn, cid).unwrap();
        let read = || conn.query_row("SELECT last_text FROM local_channels WHERE peer_id = ?1",
             [cid], |r| r.get::<_, String>(0)).unwrap();
        assert_eq!(read(), "Сообщение");
        let raw: String = conn.query_row("SELECT text FROM messages WHERE peer_id = ?1",
            [cid], |r| r.get(0)).unwrap();
        assert_eq!(raw, "sealed SECRET");
        conn.execute("UPDATE messages SET entities = '[]' WHERE peer_id = ?1", [cid]).unwrap();
        assert_eq!(load_quote_previews(&conn, cid, &[1]).unwrap()[0].text, "sealed SECRET");
        refresh_local_channel_preview(&conn, cid).unwrap();
        assert_eq!(read(), "sealed SECRET");
    }

    #[test]
    fn compact_quote_masks_before_crlf_normalization_and_truncation() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let row = MessageRow { text: "🎲\r\nsealed W3CODE public".into(),
            entities: vec![Entity { kind: "spoiler".into(), offset: 11, length: 6, target: None }],
            ..message(1)
        };
        save_messages(&mut conn, &[row]).unwrap();
        let q = load_quote_previews(&conn, 7, &[1]).unwrap();
        assert_eq!(q[0].text, "🎲 sealed •••••• public");
    }

    #[test]
    fn load_quote_previews_dedups_caps_normalizes_and_truncates() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        assert!(load_quote_previews(&conn, 7, &[]).unwrap().is_empty());

        let mut rows: Vec<MessageRow> = (1..=80)
            .map(|id| MessageRow {
                sender_id: Some(100 + i64::from(id)),
                sender_name: format!("User {id}"),
                outgoing: id % 2 == 0,
                text: format!("msg {id}"),
                ..message(id)
            })
            .collect();
        rows[0].text = "line1\r\nline2\nline3\rline4".into();
        rows[0].deleted = true;
        rows[1].text = "é".repeat(220);
        rows[2].text = "😀".repeat(225);
        rows.push(MessageRow {
            peer_id: 99,
            text: "other chat".into(),
            ..message(1)
        });
        save_messages(&mut conn, &rows).unwrap();

        let mut requested = vec![1, 1, 2, 3, 2];
        requested.extend(4..=80);
        let previews = load_quote_previews(&conn, 7, &requested).unwrap();
        assert_eq!(previews.len(), 64, "unique IDs must be capped at 64");

        let p1 = previews.iter().find(|p| p.id == 1).unwrap();
        assert_eq!(p1.text, "line1 line2 line3 line4");
        assert_eq!(p1.sender_id, Some(101));
        assert_eq!(p1.sender_name, "User 1");
        assert!(!p1.outgoing);
        assert_eq!(p1.kind, "text");
        assert!(p1.deleted);

        let p2 = previews.iter().find(|p| p.id == 2).unwrap();
        assert_eq!(p2.text.chars().count(), 220);
        assert!(
            !p2.text.ends_with('…'),
            "exact 220-char text is not truncated"
        );
        assert!(p2.outgoing);

        let p3 = previews.iter().find(|p| p.id == 3).unwrap();
        assert_eq!(p3.text.chars().count(), 220);
        assert!(
            p3.text.ends_with('…'),
            "overlong multi-byte text ends with ellipsis"
        );
        assert_eq!(p3.text.chars().filter(|&c| c == '😀').count(), 219);
    }

    #[test]
    fn topic_window_decodes_only_the_final_centered_page() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let rows: Vec<_> = (1..=10)
            .map(|id| MessageRow {
                topic_id: Some(9),
                ..message(id)
            })
            .collect();
        save_messages(&mut conn, &rows).unwrap();
        let ids = |anchor, limit| {
            load_topic_window(&conn, 7, 9, anchor, limit, None)
                .unwrap()
                .into_iter()
                .map(|row| row.id)
                .collect::<Vec<_>>()
        };
        assert_eq!(ids(1, 4), [4, 3, 2, 1]);
        assert_eq!(ids(10, 4), [10, 9, 8, 7]);
        assert_eq!(ids(5, 5), [7, 6, 5, 4, 3]);
        assert_eq!(ids(5, 1), [5]);
        assert!(ids(11, 4).is_empty());
        // IDs 8 and 9 are eligible neighbors but fall outside the final page.
        conn.execute("UPDATE messages SET web = '{' WHERE id IN (8, 9)", [])
            .unwrap();
        assert_eq!(ids(5, 4), [7, 6, 5, 4]);
        assert!(load_topic_window(&conn, 7, 9, 8, 4, None).is_err());
    }

    #[test]
    fn load_channel_feed_merges_active_and_local_channels_with_keyset_cursor() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(
            &mut conn,
            0,
            &[
                DialogRow {
                    kind: "channel".into(),
                    archived: false,
                    ..dialog(-10010, "Tech News")
                },
                DialogRow {
                    kind: "channel".into(),
                    archived: true,
                    ..dialog(-10011, "Archived Chan")
                },
                DialogRow {
                    kind: "user".into(),
                    archived: false,
                    ..dialog(77, "Alice")
                },
            ],
            false,
        )
        .unwrap();
        conn.execute(
            "INSERT INTO local_channels (peer_id, access_hash, username, title, photo_id, added_at)
             VALUES (-10020, 123, 'localnews', 'Local Feed', NULL, 1000)",
            [],
        )
        .unwrap();
        save_messages(
            &mut conn,
            &[
                MessageRow {
                    peer_id: -10010,
                    id: 1,
                    date: 100,
                    text: "p1".into(),
                    ..message(1)
                },
                MessageRow {
                    peer_id: -10010,
                    id: 5,
                    date: 200,
                    text: "active tie higher peer".into(),
                    ..message(5)
                },
                MessageRow {
                    peer_id: -10020,
                    id: 5,
                    date: 200,
                    text: "local tie lower peer".into(),
                    ..message(5)
                },
                MessageRow {
                    peer_id: -10010,
                    id: 3,
                    date: 200,
                    text: "active same sec low".into(),
                    ..message(3)
                },
                MessageRow {
                    peer_id: -10010,
                    id: 4,
                    date: 250,
                    text: "deleted post".into(),
                    deleted: true,
                    ..message(4)
                },
                MessageRow {
                    peer_id: -10011,
                    id: 2,
                    date: 300,
                    text: "archived".into(),
                    ..message(2)
                },
                MessageRow {
                    peer_id: 77,
                    id: 9,
                    date: 400,
                    text: "dm".into(),
                    ..message(9)
                },
            ],
        )
        .unwrap();

        let page1 = load_channel_feed(&conn, 1, None, None, None, None, false).unwrap();
        assert_eq!(page1.len(), 1);
        assert_eq!(page1[0].peer_id, -10010);
        assert_eq!(page1[0].message.id, 5);

        let last1 = &page1[0];
        let page2 = load_channel_feed(
            &conn,
            2,
            Some(last1.message.date),
            Some(last1.message.id),
            Some(last1.peer_id),
            None,
            false,
        )
        .unwrap();
        assert_eq!(page2.len(), 2);
        assert_eq!(page2[0].peer_id, -10020);
        assert!(page2[0].is_local);
        assert_eq!(page2[0].peer_title, "Local Feed");
        assert_eq!(page2[1].peer_id, -10010);
        assert_eq!(page2[1].message.id, 3);

        let last2 = page2.last().unwrap();
        let page3 = load_channel_feed(
            &conn,
            10,
            Some(last2.message.date),
            Some(last2.message.id),
            Some(last2.peer_id),
            None,
            false,
        )
        .unwrap();
        assert_eq!(page3.len(), 1);
        assert_eq!(page3[0].message.id, 1);

        let only_local =
            load_channel_feed(&conn, 10, None, None, None, Some(-10020), false).unwrap();
        assert_eq!(only_local.len(), 1);
        assert_eq!(only_local[0].peer_title, "Local Feed");

        let with_archived = load_channel_feed(&conn, 20, None, None, None, None, true).unwrap();
        assert!(with_archived.iter().any(|p| p.peer_id == -10011));

        for archived in [false, true] {
            for (date, id, peer) in [
                (None, None, None),
                (Some(200), None, None),
                (Some(200), Some(5), None),
                (Some(200), Some(5), Some(-10010)),
                (Some(200), Some(5), Some(-10020)),
            ] {
                let all = load_channel_feed(&conn, 20, date, id, peer, None, archived).unwrap();
                for channel in [-10010, -10011, -10020, 77] {
                    let filtered =
                        load_channel_feed(&conn, 2, date, id, peer, Some(channel), archived)
                            .unwrap();
                    let expected = all.iter().filter(|p| p.peer_id == channel).take(2);
                    assert!(filtered.iter().all(|p| p.peer_id == channel));
                    assert!(
                        filtered
                            .iter()
                            .map(|p| p.message.id)
                            .eq(expected.map(|p| p.message.id))
                    );
                }
            }
        }
    }

    #[test]
    fn filtered_feed_crosses_dense_and_sparse_pages_without_gaps_or_duplicates() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let channel = DialogRow {
            kind: "channel".into(),
            ..dialog(-10010, "Tech")
        };
        save_dialogs(&mut conn, 0, &[channel], false).unwrap();
        let mut rows: Vec<_> = (1..=12)
            .map(|id| MessageRow {
                peer_id: -10010,
                date: if id > 6 { 300 } else { 100 },
                ..message(id)
            })
            .collect();
        rows.extend((1..=60).map(|id| MessageRow {
            peer_id: 99,
            date: 200,
            ..message(id)
        }));
        save_messages(&mut conn, &rows).unwrap();
        mark_messages_deleted(&mut conn, Some(-10010), &[8]).unwrap();
        let mut cursor = (None, None, None);
        let mut seen = Vec::new();
        for _ in 0..5 {
            let page =
                load_channel_feed(&conn, 3, cursor.0, cursor.1, cursor.2, Some(-10010), false)
                    .unwrap();
            let Some(last) = page.last() else { break };
            cursor = (
                Some(last.message.date),
                Some(last.message.id),
                Some(last.peer_id),
            );
            assert!(page.iter().all(|post| post.peer_id == -10010));
            seen.extend(page.iter().map(|post| post.message.id));
        }
        assert_eq!(seen, [12, 11, 10, 9, 7, 6, 5, 4, 3, 2, 1]);
    }

    #[test]
    fn load_cached_authors_deduplicates_positive_user_senders() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let authors = load_cached_authors(&conn, -10010, 10).unwrap();
        assert!(authors.is_empty());
        save_messages(
            &mut conn,
            &[
                MessageRow {
                    peer_id: -10010,
                    id: 10,
                    sender_id: Some(111),
                    sender_name: "Bob".into(),
                    date: 500,
                    ..message(10)
                },
                MessageRow {
                    peer_id: -10010,
                    id: 11,
                    sender_id: Some(222),
                    sender_name: "Alice".into(),
                    date: 600,
                    ..message(11)
                },
                MessageRow {
                    peer_id: -10010,
                    id: 12,
                    sender_id: Some(111),
                    sender_name: "Bob".into(),
                    date: 700,
                    ..message(12)
                },
                MessageRow {
                    peer_id: -10010,
                    id: 13,
                    sender_id: Some(-10010),
                    sender_name: "Channel".into(),
                    date: 800,
                    ..message(13)
                },
            ],
        )
        .unwrap();
        let authors = load_cached_authors(&conn, -10010, 10).unwrap();
        assert_eq!(authors.len(), 2);
        assert_eq!(authors[0], (111, "Bob".to_owned()));
        assert_eq!(authors[1], (222, "Alice".to_owned()));
    }

    #[test]
    fn load_channel_feed_partial_cursor_never_re_returns_boundary_rows() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(
            &mut conn,
            0,
            &[DialogRow {
                kind: "channel".into(),
                archived: false,
                ..dialog(-10010, "Tech News")
            }],
            false,
        )
        .unwrap();
        save_messages(
            &mut conn,
            &[
                MessageRow {
                    peer_id: -10010,
                    id: 1,
                    date: 100,
                    text: "older".into(),
                    ..message(1)
                },
                MessageRow {
                    peer_id: -10010,
                    id: 3,
                    date: 200,
                    text: "same-sec-low".into(),
                    ..message(3)
                },
                MessageRow {
                    peer_id: -10010,
                    id: 5,
                    date: 200,
                    text: "same-sec-high".into(),
                    ..message(5)
                },
            ],
        )
        .unwrap();

        // Only before_date supplied: strictly older date only (never date=200).
        let by_date = load_channel_feed(&conn, 10, Some(200), None, None, None, false).unwrap();
        assert_eq!(
            by_date.iter().map(|p| p.message.id).collect::<Vec<_>>(),
            vec![1]
        );

        // before_date + before_id without before_peer_id: never re-returns id=5 at date=200.
        let by_date_id =
            load_channel_feed(&conn, 10, Some(200), Some(5), None, None, false).unwrap();
        assert_eq!(
            by_date_id.iter().map(|p| p.message.id).collect::<Vec<_>>(),
            vec![3, 1]
        );
    }

    #[test]
    fn reconcile_dialog_generation_preserves_local_channel_message_pins() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(
            &mut conn,
            0,
            &[dialog(7, "Alice"), dialog(8, "Gone")],
            false,
        )
        .unwrap();
        conn.execute(
            "INSERT INTO local_channels (peer_id, access_hash, username, title, photo_id, added_at)
             VALUES (-10020, 123, 'localnews', 'Local Feed', NULL, 1000)",
            [],
        )
        .unwrap();
        save_messages(
            &mut conn,
            &[
                MessageRow {
                    peer_id: -10020,
                    id: 42,
                    text: "local pinned".into(),
                    ..message(42)
                },
                MessageRow {
                    peer_id: 8,
                    id: 9,
                    text: "gone pinned".into(),
                    ..message(9)
                },
            ],
        )
        .unwrap();
        set_local_message_pin(&mut conn, -10020, 42, true, 100).unwrap();
        set_local_message_pin(&mut conn, 8, 9, true, 100).unwrap();

        let seen: std::collections::HashSet<i64> = [7].into_iter().collect();
        reconcile_dialog_generation(&conn, &seen, false, false).unwrap();

        assert_eq!(list_local_message_pins(&conn, -10020).unwrap().len(), 1);
        assert!(list_local_message_pins(&conn, 8).unwrap().is_empty());
    }

    #[test]
    fn save_messages_inner_diff_guard_skips_unchanged_rows_and_writes_changes() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let row = MessageRow {
            peer_id: 7,
            id: 1,
            text: "hello".into(),
            ..message(1)
        };
        save_messages(&mut conn, std::slice::from_ref(&row)).unwrap();

        let before = conn.total_changes();
        save_messages(&mut conn, std::slice::from_ref(&row)).unwrap();
        assert_eq!(
            conn.total_changes(),
            before,
            "unchanged re-upsert must skip disk write"
        );

        let edited = MessageRow {
            text: "edited".into(),
            edited: true,
            ..row.clone()
        };
        save_messages(&mut conn, &[edited]).unwrap();
        assert!(
            conn.total_changes() > before,
            "changed row must still write"
        );
        assert_eq!(get_message(&conn, 7, 1).unwrap().text, "edited");
    }

    #[test]
    fn batch_delete_scopes_pins_and_translations_even_for_uncached_ids() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let channel = CHANNEL_ID_CEILING - 1;
        let other = CHANNEL_ID_CEILING - 2;
        let keys = [
            (7, 10),
            (-8, 11),
            (7, 12),
            (channel, 10),
            (channel, 11),
            (other, 10),
        ];
        // A live-cache trim may have evicted the message while its pin and translations remain.
        for (peer, id) in keys {
            conn.execute(
                "INSERT INTO local_message_pins (peer_id, message_id, pinned_at) VALUES (?1, ?2, 100)",
                params![peer, id],
            ).unwrap();
            for lang in ["en", "ru"] {
                save_translation(&conn, peer, id, lang, "google", "text", &[], 100).unwrap();
            }
        }
        let check = |conn: &Connection, expected: &[(i64, i32)]| {
            for key @ (peer, id) in keys {
                let keep = expected.contains(&key);
                let pinned = conn
                    .prepare(
                        "SELECT 1 FROM local_message_pins WHERE peer_id = ?1 AND message_id = ?2",
                    )
                    .unwrap()
                    .exists(params![peer, id])
                    .unwrap();
                assert_eq!(pinned, keep, "pin {key:?}");
                for lang in ["en", "ru"] {
                    let cached = cached_translation(conn, peer, id, lang, "google").unwrap();
                    assert_eq!(cached.is_some(), keep, "translation {key:?} {lang}");
                }
            }
        };
        delete_messages(&mut conn, false, None, &[11, 10, 10]).unwrap();
        check(&conn, &[(7, 12), (channel, 10), (channel, 11), (other, 10)]);
        delete_messages(&mut conn, false, Some(channel), &[10, 11, 12]).unwrap();
        check(&conn, &[(7, 12), (other, 10)]);
    }

    #[test]
    fn delete_messages_and_clear_chat_purge_translations_cache() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let ch = -10077_i64;
        save_dialogs(
            &mut conn,
            0,
            &[dialog(7, "Alice"), dialog(ch, "Chan")],
            false,
        )
        .unwrap();
        save_messages(
            &mut conn,
            &[
                MessageRow {
                    peer_id: 7,
                    id: 10,
                    text: "secret dm".into(),
                    ..message(10)
                },
                MessageRow {
                    peer_id: 7,
                    id: 11,
                    text: "keep dm".into(),
                    ..message(11)
                },
                MessageRow {
                    peer_id: ch,
                    id: 20,
                    text: "secret ch".into(),
                    ..message(20)
                },
            ],
        )
        .unwrap();
        save_translation(&conn, 7, 10, "ru", "google", "секрет", &[], 100).unwrap();
        save_translation(&conn, 7, 11, "ru", "google", "оставить", &[], 100).unwrap();
        save_translation(&conn, ch, 20, "ru", "google", "канал", &[], 100).unwrap();

        delete_messages(&mut conn, false, None, &[10]).unwrap();
        assert!(
            cached_translation(&conn, 7, 10, "ru", "google")
                .unwrap()
                .is_none()
        );
        assert!(
            cached_translation(&conn, 7, 11, "ru", "google")
                .unwrap()
                .is_some()
        );

        delete_messages(&mut conn, false, Some(ch), &[20]).unwrap();
        assert!(
            cached_translation(&conn, ch, 20, "ru", "google")
                .unwrap()
                .is_none()
        );

        clear_or_archive_chat_with_outbox(&mut conn, 7, false).unwrap();
        assert!(
            cached_translation(&conn, 7, 11, "ru", "google")
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn malformed_random_ids_preserve_outbox_row() -> rusqlite::Result<()> {
        let mut conn = Connection::open_in_memory()?;
        conn.execute_batch(
            "CREATE TABLE outgoing_queue (id INTEGER PRIMARY KEY, peer_id INTEGER, topic_id INTEGER, random_ids TEXT, payload TEXT);
             INSERT INTO outgoing_queue VALUES (1, 42, NULL, '[', '{\"kind\":\"files\"}');",
        )?;
        for keep_cached in [false, true] {
            assert!(matches!(
                clear_or_archive_chat_with_outbox(&mut conn, 42, keep_cached),
                Err(rusqlite::Error::FromSqlConversionFailure(
                    1,
                    rusqlite::types::Type::Text,
                    _
                ))
            ));
            let ids: String = conn.query_row(
                "SELECT random_ids FROM outgoing_queue WHERE id = 1",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(ids, "[");
        }
        Ok(())
    }

    #[test]
    fn chat_purge_returns_only_staged_file_ids() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        conn.execute(
            "INSERT INTO outgoing_queue (peer_id, topic_id, reply_to, random_ids, payload, next_try)
             VALUES (42, NULL, NULL, '[201]', '{\"kind\":\"text\",\"body\":\"draft\"}', 100)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO outgoing_queue (peer_id, topic_id, reply_to, random_ids, payload, next_try)
             VALUES (99, NULL, NULL, '[201]', '{\"kind\":\"files\",\"caption\":\"\",\"files\":[]}', 100)",
            [],
        )
        .unwrap();

        // A text job's Telegram random ID may numerically match another job's
        // staged filename. Purging the text row must not unlink that file.
        assert_eq!(
            clear_or_archive_chat_with_outbox(&mut conn, 42, false).unwrap(),
            vec![(None, Vec::new())]
        );
        assert_eq!(
            clear_or_archive_chat_with_outbox(&mut conn, 99, false).unwrap(),
            vec![(None, vec![201])]
        );

        conn.execute(
            "INSERT INTO outgoing_queue (peer_id, topic_id, reply_to, random_ids, payload, next_try)
             VALUES (77, NULL, NULL, '[202]', '{\"kind\":\"files\",\"caption\":\"\",\"files\":[]}', 100),
                    (88, NULL, NULL, '[202]', '{\"kind\":\"files\",\"caption\":\"\",\"files\":[]}', 100)",
            [],
        )
        .unwrap();
        assert_eq!(
            clear_or_archive_chat_with_outbox(&mut conn, 77, false).unwrap(),
            vec![(None, Vec::new())]
        );
        assert_eq!(
            clear_or_archive_chat_with_outbox(&mut conn, 88, false).unwrap(),
            vec![(None, vec![202])]
        );
    }

    #[test]
    fn optional_json_distinguishes_sql_null_from_invalid_text() -> rusqlite::Result<()> {
        let conn = Connection::open_in_memory()?;
        let decode = |sql: &str| {
            conn.query_row(sql, [], |row| {
                decode_optional_json::<serde_json::Value>(row, 0)
            })
        };
        assert_eq!(decode("SELECT NULL")?, None);
        assert_eq!(decode("SELECT 'null'")?, Some(serde_json::Value::Null));
        assert!(matches!(
            decode("SELECT '{'"),
            Err(rusqlite::Error::FromSqlConversionFailure(
                0,
                rusqlite::types::Type::Text,
                _
            ))
        ));
        Ok(())
    }

    #[test]
    fn note_last_seen_clamps_online_expiry_and_set_server_pin_recompacts() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let now = unix_now();
        note_last_seen(&conn, 77, "online", now + 600).unwrap();
        let seen = last_seen_checked(&conn, 77).unwrap().unwrap();
        assert!(
            seen.at <= unix_now() + 1,
            "online expiry must be clamped to now"
        );
        // Monotonic guard within the same kind: older online timestamp must not roll back `at`.
        note_last_seen(&conn, 77, "online", now - 300).unwrap();
        let seen_same = last_seen_checked(&conn, 77).unwrap().unwrap();
        assert!(seen_same.at >= seen.at);
        // Transition to a different kind ("offline") accepts its real activity timestamp.
        note_last_seen(&conn, 77, "offline", now - 120).unwrap();
        let seen_off = last_seen_checked(&conn, 77).unwrap().unwrap();
        assert_eq!(seen_off.kind, "offline");
        assert_eq!(seen_off.at, now - 120);

        save_dialogs(
            &mut conn,
            0,
            &[dialog(1, "A"), dialog(2, "B"), dialog(3, "C")],
            false,
        )
        .unwrap();
        set_server_pin(&mut conn, 3, true).unwrap();
        set_server_pin(&mut conn, 3, false).unwrap();
        let positions: Vec<i64> = {
            let mut stmt = conn
                .prepare("SELECT position FROM dialogs WHERE archived = 0 ORDER BY position ASC")
                .unwrap();
            stmt.query_map([], |r| r.get(0))
                .unwrap()
                .map(|r| r.unwrap())
                .collect()
        };
        assert_eq!(positions, vec![0, 1, 2]);

        // Regression test: delete_messages_inner refreshes all 6 dialog preview columns (incl. last_reply_to_id).
        save_messages(
            &mut conn,
            &[
                MessageRow {
                    peer_id: 1,
                    id: 10,
                    text: "earlier".into(),
                    date: 100,
                    outgoing: true,
                    sender_id: Some(99),
                    reply_to_id: Some(5),
                    ..message(10)
                },
                MessageRow {
                    peer_id: 1,
                    id: 11,
                    text: "latest".into(),
                    date: 200,
                    outgoing: false,
                    sender_id: Some(1),
                    reply_to_id: None,
                    ..message(11)
                },
            ],
        )
        .unwrap();
        conn.execute(
            "UPDATE dialogs SET last_id = 11, last_text = 'latest', last_date = 200 WHERE peer_id = 1",
            [],
        )
        .unwrap();
        delete_messages_inner(&conn, Some(1), &[11]).unwrap();
        let row: (i32, String, i64, bool, i64, Option<i32>) = conn
            .query_row(
                "SELECT last_id, last_text, last_date, last_outgoing, last_sender_id, last_reply_to_id
                 FROM dialogs WHERE peer_id = 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
            .unwrap();
        assert_eq!(row, (10, "earlier".to_string(), 100, true, 99, Some(5)));
    }

    #[test]
    fn late_history_does_not_overwrite_fresher_edit_or_resurrect_deleted_message() {
        let mut conn = Connection::open_in_memory().unwrap();
        store::ensure_migrated(&mut conn).unwrap();

        // 1. Live edit cached with newer edit_date; late unedited/older history must not clobber it.
        let edited_v2 = MessageRow {
            id: 10,
            peer_id: 7,
            text: "edited v2".into(),
            edited: true,
            edit_date: Some(2_000),
            ..message(10)
        };
        save_messages(&mut conn, &[edited_v2]).unwrap();

        let stale_unedited = MessageRow {
            id: 10,
            peer_id: 7,
            text: "original v1".into(),
            edited: false,
            edit_date: None,
            ..message(10)
        };
        let stale_older_edit = MessageRow {
            id: 10,
            peer_id: 7,
            text: "older edit".into(),
            edited: true,
            edit_date: Some(1_500),
            ..message(10)
        };
        sync_history_page(&mut conn, false, 7, None, 10, &[stale_unedited]).unwrap();
        let after_unedited = get_message_checked(&conn, 7, 10).unwrap().unwrap();
        assert_eq!(after_unedited.text, "edited v2");
        assert!(after_unedited.edited);
        assert_eq!(after_unedited.edit_date, Some(2_000));
        assert!(load_revisions(&conn, 7, 10).unwrap().is_empty());

        save_messages(&mut conn, &[stale_older_edit]).unwrap();
        let after_older = get_message_checked(&conn, 7, 10).unwrap().unwrap();
        assert_eq!(after_older.text, "edited v2");

        // Genuine newer edit must still apply and archive the previous version.
        let newer_v3 = MessageRow {
            id: 10,
            peer_id: 7,
            text: "edited v3".into(),
            edited: true,
            edit_date: Some(3_000),
            ..message(10)
        };
        sync_history_page(&mut conn, false, 7, None, 10, &[newer_v3]).unwrap();
        let after_newer = get_message_checked(&conn, 7, 10).unwrap().unwrap();
        assert_eq!(after_newer.text, "edited v3");
        assert_eq!(after_newer.edit_date, Some(3_000));

        // 2. Own edit survives an equal-timestamp stale history page, then accepts strictly newer echo.
        apply_own_edit(&conn, 7, 10, "own v4", &[]).unwrap();
        let same_ts_stale = MessageRow {
            id: 10,
            peer_id: 7,
            text: "edited v3".into(),
            edited: true,
            edit_date: Some(3_000),
            ..message(10)
        };
        save_messages(&mut conn, &[same_ts_stale]).unwrap();
        assert_eq!(
            get_message_checked(&conn, 7, 10).unwrap().unwrap().text,
            "own v4"
        );

        let echo_v4 = MessageRow {
            id: 10,
            peer_id: 7,
            text: "own v4 echoed".into(),
            edited: true,
            edit_date: Some(3_100),
            ..message(10)
        };
        save_messages(&mut conn, &[echo_v4]).unwrap();
        assert_eq!(
            get_message_checked(&conn, 7, 10).unwrap().unwrap().text,
            "own v4 echoed"
        );

        // 3. Normal deletion (save=false) tombstones the ID so late history cannot resurrect it.
        let victim = MessageRow {
            id: 20,
            peer_id: 7,
            text: "to delete".into(),
            ..message(20)
        };
        save_messages(&mut conn, std::slice::from_ref(&victim)).unwrap();
        delete_messages(&mut conn, false, Some(7), &[20]).unwrap();
        assert!(get_message_checked(&conn, 7, 20).unwrap().is_none());

        sync_history_page(&mut conn, false, 7, None, 10, &[victim]).unwrap();
        assert!(
            get_message_checked(&conn, 7, 20).unwrap().is_none(),
            "late history must not resurrect a physically deleted message"
        );

        // 4. Account-wide delete (channel_peer_id = None) before cache insert also blocks late history.
        delete_messages(&mut conn, false, None, &[30]).unwrap();
        let uncached_victim = MessageRow {
            id: 30,
            peer_id: 7,
            text: "deleted before cached".into(),
            ..message(30)
        };
        sync_history_page(&mut conn, false, 7, None, 10, &[uncached_victim]).unwrap();
        assert!(
            get_message_checked(&conn, 7, 30).unwrap().is_none(),
            "account-wide delete tombstone must prevent late history from inserting uncached deleted message"
        );
    }

    #[test]
    fn wave1_stale_edit_protects_attachments_and_same_second_live_edits() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        // #003: fresher edit with new.pdf must not be clobbered by stale edit carrying old.pdf
        let fresh = MessageRow {
            id: 50,
            peer_id: 7,
            text: "fresh caption".into(),
            kind: "document".into(),
            file_name: "new.pdf".into(),
            file_size: 2048,
            edited: true,
            edit_date: Some(2000),
            ..message(50)
        };
        save_messages_live_inner(&conn, &[fresh]).unwrap();
        let stale = MessageRow {
            id: 50,
            peer_id: 7,
            text: "old caption".into(),
            kind: "document".into(),
            file_name: "old.pdf".into(),
            file_size: 1024,
            edited: true,
            edit_date: Some(1500),
            ..message(50)
        };
        let out = save_messages_live_inner(&conn, &[stale]).unwrap();
        assert!(out.accepted.is_empty());
        assert!(out.rejected.contains(&(7, 50)));
        let stored = get_message(&conn, 7, 50).unwrap();
        assert_eq!(stored.text, "fresh caption");
        assert_eq!(stored.file_name, "new.pdf");
        assert_eq!(stored.file_size, 2048);

        // #004: two live edits in the SAME second advance local_rev and reject stale snapshot
        let edit2_same_sec = MessageRow {
            id: 50,
            peer_id: 7,
            text: "second edit same second".into(),
            kind: "document".into(),
            file_name: "v2.pdf".into(),
            file_size: 4096,
            edited: true,
            edit_date: Some(2000),
            ..message(50)
        };
        let out2 = save_messages_live_inner(&conn, &[edit2_same_sec]).unwrap();
        assert_eq!(out2.accepted.len(), 1);
        assert_eq!(
            get_message(&conn, 7, 50).unwrap().text,
            "second edit same second"
        );
        let stale_snap_same_sec = MessageRow {
            id: 50,
            peer_id: 7,
            text: "first edit snapshot".into(),
            kind: "document".into(),
            file_name: "new.pdf".into(),
            file_size: 2048,
            edited: true,
            edit_date: Some(2000),
            ..message(50)
        };
        save_messages(&mut conn, &[stale_snap_same_sec]).unwrap();
        let after_snap = get_message(&conn, 7, 50).unwrap();
        assert_eq!(after_snap.text, "second edit same second");
        assert_eq!(after_snap.file_name, "v2.pdf");
    }

    #[test]
    fn wave1_dialog_sync_refreshes_stale_and_reconciles_deleted_unread_and_mute_expiry() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(
            &mut conn,
            0,
            &[
                DialogRow {
                    unread: 0,
                    last_id: 1,
                    last_text: "old".into(),
                    ..dialog(1, "Alice")
                },
                DialogRow {
                    unread: 1,
                    last_id: 10,
                    last_text: "hi".into(),
                    ..dialog(2, "Bob")
                },
            ],
            false,
        )
        .unwrap();
        // #014: capture live_rev before RPC, bump dialog 2 concurrently, leave dialog 1 untouched
        let pre_rpc_revs = dialog_live_revs(&conn).unwrap();
        bump_unread(&conn, 2, 1).unwrap();
        let refreshed_1 = DialogRow {
            unread: 5,
            last_id: 9,
            last_text: "fresh from server".into(),
            read_outbox: 8,
            unread_mark: true,
            ..dialog(1, "Alice")
        };
        let stale_2 = DialogRow {
            unread: 0,
            last_id: 10,
            last_text: "stale".into(),
            ..dialog(2, "Bob")
        };
        save_dialogs_generation_page_with_revs(
            &mut conn,
            0,
            &[refreshed_1, stale_2],
            false,
            false,
            &pre_rpc_revs,
        )
        .unwrap();
        let rows = load_dialogs(&conn).unwrap();
        assert_eq!(rows[0].last_text, "fresh from server");
        assert_eq!(rows[0].unread, 5);
        assert_eq!(rows[0].read_outbox, 8);
        assert!(rows[0].unread_mark);
        assert_eq!(
            rows[1].unread, 2,
            "concurrent live bump survives stale page"
        );

        // #080: deleting the only unread incoming message decrements dialogs.unread
        let msg = MessageRow {
            peer_id: 2,
            id: 11,
            outgoing: false,
            ..message(11)
        };
        save_messages(&mut conn, &[msg]).unwrap();
        note_read_inbox_with_max_id(&conn, 2, 1, 10).unwrap();
        delete_messages(&mut conn, false, Some(2), &[11]).unwrap();
        assert_eq!(load_dialogs(&conn).unwrap()[1].unread, 0);

        // #081: temporary mute_until in the past evaluates as unmuted dynamically
        set_dialog_mute_until(&conn, 1, 1).unwrap();
        assert_eq!(muted_and_title(&conn, 1).0, Some(false));
        assert!(!load_dialogs(&conn).unwrap()[0].muted);
    }

    #[test]
    fn wave9_unread_dedup_and_local_channel_media_preservation() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(
            &mut conn,
            0,
            &[DialogRow {
                unread: 0,
                ..dialog(1, "Alice")
            }],
            false,
        )
        .unwrap();
        note_read_inbox_with_max_id(&conn, 1, 0, 50).unwrap();
        // Duplicate IDs in a single batch must count only once.
        let delta = bump_unread_above_read_inbox(&conn, 1, &[51, 51, 52, 49]).unwrap();
        assert_eq!(delta, 2);
        assert_eq!(load_dialogs(&conn).unwrap()[0].unread, 2);

        // Local channel reconciliation with save_deleted = false preserves media_path rows.
        let ch_peer = -1_000_000_000_777;
        upsert_local_channel(
            &conn,
            &LocalChannelRow {
                peer_id: ch_peer,
                access_hash: 123,
                username: "chan".into(),
                title: "Chan".into(),
                photo_id: None,
                last_msg_id: 11,
                unread_count: 0,
                last_text: "media".into(),
                last_date: 1000,
                added_at: 900,
                subscription_id: String::new(),
                read_through_id: 11,
            },
        )
        .unwrap();
        save_messages(
            &mut conn,
            &[
                MessageRow {
                    peer_id: ch_peer,
                    id: 10,
                    text: "plain".into(),
                    media_path: None,
                    ..message(10)
                },
                MessageRow {
                    peer_id: ch_peer,
                    id: 11,
                    text: "media".into(),
                    media_path: Some("deleted_media/keep.jpg".into()),
                    ..message(11)
                },
            ],
        )
        .unwrap();
        let present = std::collections::HashSet::new();
        let snapshot = history_snapshot(&conn, ch_peer, None).unwrap();
        reconcile_local_channel_deleted_in_tx(&conn, ch_peer, 10, &snapshot, &present, false, 9999)
            .unwrap();
        let rows = load_messages(&conn, ch_peer, None, 10).unwrap();
        assert_eq!(
            rows.len(),
            1,
            "plain row deleted, media-backed row preserved"
        );
        assert_eq!(rows[0].id, 11);
        assert!(rows[0].deleted);
        assert_eq!(
            rows[0].media_path.as_deref(),
            Some("deleted_media/keep.jpg")
        );
    }

    #[test]
    fn forget_chat_clears_message_tombstones_and_archive_bumps_live_rev() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let peer_id = 4201i64;
        save_dialogs(
            &mut conn,
            0,
            &[DialogRow {
                last_id: 5,
                ..dialog(peer_id, "ForgetMe")
            }],
            false,
        )
        .unwrap();
        save_messages(
            &mut conn,
            &[MessageRow {
                peer_id,
                ..message(5)
            }],
        )
        .unwrap();
        delete_messages(&mut conn, false, Some(peer_id), &[5]).unwrap();
        assert!(is_tombstoned(&conn, peer_id, 5).unwrap());

        let rev_before: i64 = conn
            .query_row(
                "SELECT live_rev FROM dialogs WHERE peer_id = ?1",
                [peer_id],
                |r| r.get(0),
            )
            .unwrap();
        let _ = clear_or_archive_chat_with_outbox(&mut conn, peer_id, true).unwrap();
        let rev_after: i64 = conn
            .query_row(
                "SELECT live_rev FROM dialogs WHERE peer_id = ?1",
                [peer_id],
                |r| r.get(0),
            )
            .unwrap();
        assert!(
            rev_after > rev_before,
            "archive_chat_ops must bump live_rev"
        );

        forget_chat(&mut conn, peer_id).unwrap();
        assert!(
            !is_tombstoned(&conn, peer_id, 5).unwrap(),
            "forget_chat must clear message_tombstones for the forgotten peer"
        );
    }

    #[test]
    fn recompact_unarchived_positions_handles_archived_dialog_at_zero() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let archived_peer = 5101i64;
        let active_peer = 5102i64;
        let mut d_arch = dialog(archived_peer, "Archived");
        d_arch.archived = true;
        let d_act = dialog(active_peer, "Active");
        save_dialogs(&mut conn, 0, &[d_arch, d_act], false).unwrap();
        // Force archived peer at position 0 and active peer at position 5.
        conn.execute(
            "UPDATE dialogs SET position = 0 WHERE peer_id = ?1",
            [archived_peer],
        )
        .unwrap();
        conn.execute(
            "UPDATE dialogs SET position = 5 WHERE peer_id = ?1",
            [active_peer],
        )
        .unwrap();

        recompact_unarchived_positions(&conn)
            .expect("compaction must relocate conflicting archived row");
        let active_pos: i64 = conn
            .query_row(
                "SELECT position FROM dialogs WHERE peer_id = ?1",
                [active_peer],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(active_pos, 0);
    }

    #[test]
    fn hard_delete_refreshes_once_after_the_batch_and_clears_empty_preview() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let d = DialogRow {
            last_id: 5,
            unread: 0,
            ..dialog(7, "Batch")
        };
        save_dialogs(&mut conn, 0, &[d], false).unwrap();
        let photo = MessageRow {
            kind: "photo".into(),
            text: String::new(),
            sender_id: None,
            reply_to_id: Some(1),
            ..message(2)
        };
        save_messages(&mut conn, &[photo, message(3), message(4), message(5)]).unwrap();
        delete_messages(&mut conn, true, Some(7), &[3]).unwrap();
        let rev = dialog_live_revs(&conn)
            .unwrap()
            .get(&7)
            .copied()
            .unwrap_or(0);
        delete_messages(&mut conn, false, Some(7), &[5, 4, 5]).unwrap();
        let preview = &load_dialogs(&conn).unwrap()[0];
        assert_eq!(preview.last_id, 2);
        assert_eq!(preview.last_text, "Фото");
        assert_eq!(preview.last_date, 1002);
        assert!(preview.last_outgoing);
        assert_eq!(preview.last_sender_id, None);
        assert_eq!(preview.last_reply_to_id, Some(1));
        assert_eq!(dialog_live_revs(&conn).unwrap()[&7], rev + 1);
        delete_messages(&mut conn, false, Some(7), &[2]).unwrap();
        let empty = &load_dialogs(&conn).unwrap()[0];
        assert_eq!(empty.last_id, 0);
        assert!(empty.last_text.is_empty());
        assert_eq!(empty.last_date, 0);
        assert!(!empty.last_outgoing);
        assert_eq!(empty.last_sender_id, None);
        assert_eq!(empty.last_reply_to_id, None);
        assert!(get_message(&conn, 7, 3).unwrap().deleted);
    }

    #[test]
    fn hard_delete_account_wide_and_channel_keep_independent_previews() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let channel = CHANNEL_ID_CEILING - 1;
        let dialogs = [7, channel].map(|peer| DialogRow {
            last_id: 3,
            unread: 1,
            ..dialog(peer, "Peer")
        });
        save_dialogs(&mut conn, 0, &dialogs, false).unwrap();
        let file = MessageRow {
            kind: "document".into(),
            text: "  ".into(),
            file_name: "notes.txt".into(),
            ..message(2)
        };
        let other = MessageRow {
            peer_id: channel,
            ..message(3)
        };
        save_messages(&mut conn, &[file, message(3), other]).unwrap();
        delete_messages(&mut conn, false, None, &[3, 3]).unwrap();
        let rows = load_dialogs_by_id(&conn, &[7, channel]).unwrap();
        assert_eq!(rows[0].last_text, "notes.txt");
        assert_eq!(rows[0].unread, 0);
        assert_eq!(rows[1].last_id, 3);
        assert_eq!(rows[1].unread, 1);
        delete_messages(&mut conn, false, Some(channel), &[3, 2]).unwrap();
        let rows = load_dialogs_by_id(&conn, &[7, channel]).unwrap();
        assert_eq!(rows[0].last_id, 2);
        assert_eq!(rows[1].last_id, 0);
        assert_eq!(rows[1].unread, 0);
    }

    #[test]
    fn duplicate_delete_ids_decrement_unread_only_once() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let peer_id = 6101i64;
        let mut d = dialog(peer_id, "UnreadPeer");
        d.last_id = 20;
        d.unread = 2;
        save_dialogs(&mut conn, 0, &[d], false).unwrap();
        let mut m1 = message(19);
        m1.peer_id = peer_id;
        m1.outgoing = false;
        let mut m2 = message(20);
        m2.peer_id = peer_id;
        m2.outgoing = false;
        save_messages(&mut conn, &[m1, m2]).unwrap();

        // Duplicate id 20 in the same batch must decrement unread by 1, not 2.
        delete_messages(&mut conn, false, Some(peer_id), &[20, 20, 20]).unwrap();
        let unread: i32 = conn
            .query_row(
                "SELECT unread FROM dialogs WHERE peer_id = ?1",
                [peer_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(unread, 1);
    }

    #[test]
    fn save_stale_history_preserves_deleted_metadata_and_media_path() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let peer_id = 6201i64;
        let mut orig = message(50);
        orig.peer_id = peer_id;
        orig.text = "keep me".into();
        orig.media_path = Some("deleted_media/1/50.jpg".into());
        save_messages(&mut conn, &[orig]).unwrap();

        // Mark deleted with anti-delete enabled (deleted=1, deleted_at set, media_path retained).
        delete_messages(&mut conn, true, Some(peer_id), &[50]).unwrap();
        let (del_before, del_at_before, path_before): (i64, Option<i64>, Option<String>) = conn
            .query_row(
                "SELECT deleted, deleted_at, media_path FROM messages WHERE peer_id = ?1 AND id = 50",
                [peer_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(del_before, 1);
        assert!(del_at_before.is_some());
        assert_eq!(path_before.as_deref(), Some("deleted_media/1/50.jpg"));

        // Stale history refetch arrives without deleted flags and without media_path.
        let mut stale = message(50);
        stale.peer_id = peer_id;
        stale.text = "old snapshot".into();
        stale.deleted = false;
        stale.deleted_at = None;
        stale.media_path = None;
        sync_history_page(
            &mut conn,
            false,
            peer_id,
            None,
            10,
            std::slice::from_ref(&stale),
        )
        .unwrap();
        assert_eq!(get_message(&conn, peer_id, 50).unwrap().text, "keep me");
        assert!(load_revisions(&conn, peer_id, 50).unwrap().is_empty());
        let before = conn.total_changes();
        save_messages(&mut conn, std::slice::from_ref(&stale)).unwrap();
        assert_eq!(conn.total_changes(), before);
        stale.forwards = 12;
        save_messages(&mut conn, &[stale]).unwrap();
        assert_eq!(get_message(&conn, peer_id, 50).unwrap().forwards, 12);
        assert_eq!(get_message(&conn, peer_id, 50).unwrap().text, "keep me");

        let (del_after, del_at_after, path_after): (i64, Option<i64>, Option<String>) = conn
            .query_row(
                "SELECT deleted, deleted_at, media_path FROM messages WHERE peer_id = ?1 AND id = 50",
                [peer_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(del_after, 1);
        assert_eq!(del_at_after, del_at_before);
        assert_eq!(path_after.as_deref(), Some("deleted_media/1/50.jpg"));
    }

    #[test]
    fn reconcile_dialog_generation_with_revs_preserves_zero_to_one_live_mutation() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(
            &mut conn,
            0,
            &[dialog(1, "Alice"), dialog(2, "Bob"), dialog(3, "Carol")],
            false,
        )
        .unwrap();

        // All rows start at live_rev == 0, so dialog_live_revs() returns an empty fence.
        let start_revs = dialog_live_revs(&conn).unwrap();
        assert!(start_revs.is_empty());

        // Mid-sync live update bumps peer 2 from 0 -> 1.
        bump_unread(&conn, 2, 1).unwrap();
        assert_eq!(dialog_live_revs(&conn).unwrap().get(&2), Some(&1));

        // Server generation only returned peer 1; peer 2 must be spared, peer 3 purged.
        let seen = std::collections::HashSet::from([1_i64]);
        reconcile_dialog_generation_with_revs(&conn, &seen, Some(&start_revs), false, false)
            .unwrap();

        let remaining = load_dialogs(&conn).unwrap();
        assert_eq!(
            remaining.iter().map(|d| d.id).collect::<Vec<_>>(),
            vec![1, 2]
        );
        assert_eq!(remaining[1].unread, 4);
    }

    #[test]
    fn wave_a_batch_delete_and_save_preserve_antidelete_and_tombstones() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let peer_id = 42_i64;
        let mut m1 = message(1);
        m1.peer_id = peer_id;
        m1.text = "keep-media".into();
        m1.media_path = Some("deleted_media/1/1.jpg".into());
        let mut m2 = message(2);
        m2.peer_id = peer_id;
        m2.text = "hard-del".into();
        let mut m3 = message(3);
        m3.peer_id = peer_id;
        m3.text = "anti-del".into();
        save_messages(&mut conn, &[m1.clone(), m2.clone(), m3.clone()]).unwrap();

        // Batch hard-delete: m1 (media_path) becomes deleted=1; m2 is deleted + tombstoned; 99 is uncached tombstoned.
        delete_messages(&mut conn, false, Some(peer_id), &[1, 2, 99]).unwrap();
        assert_eq!(get_message(&conn, peer_id, 1).unwrap().deleted, true);
        assert!(get_message(&conn, peer_id, 2).is_none());
        assert!(is_tombstoned(&conn, peer_id, 2).unwrap());
        assert!(is_tombstoned(&conn, peer_id, 99).unwrap());

        // Batch anti-delete on m3 + uncached 100.
        delete_messages(&mut conn, true, Some(peer_id), &[3, 100]).unwrap();
        assert_eq!(get_message(&conn, peer_id, 3).unwrap().deleted, true);

        // Batch save_messages with duplicate IDs and tombstoned IDs:
        // - 2 and 99 must stay rejected (tombstoned keep_locally=0)
        // - 100 has keep_locally=1 tombstone, so it is accepted as deleted=1
        // - duplicate 4 in same batch must apply both versions cleanly
        let mut m99 = message(99);
        m99.peer_id = peer_id;
        let mut m100 = message(100);
        m100.peer_id = peer_id;
        let mut m4a = message(4);
        m4a.peer_id = peer_id;
        m4a.text = "first".into();
        let mut m4b = message(4);
        m4b.peer_id = peer_id;
        m4b.text = "second".into();
        m4b.edited = true;
        m4b.edit_date = Some(200);
        let outcome = save_messages_live_inner(&conn, &[m2, m99, m100, m4a, m4b]).unwrap();
        assert!(outcome.rejected.contains(&(peer_id, 2)));
        assert!(outcome.rejected.contains(&(peer_id, 99)));
        assert!(get_message(&conn, peer_id, 2).is_none());
        assert!(get_message(&conn, peer_id, 99).is_none());
        assert!(get_message(&conn, peer_id, 100).unwrap().deleted);
        assert_eq!(get_message(&conn, peer_id, 4).unwrap().text, "second");
    }

    #[test]
    fn wave_a_local_message_pins_join_and_query_plans() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let peer_id = 77_i64;
        let mut m10 = message(10);
        m10.peer_id = peer_id;
        m10.text = "pinned-one".into();
        let mut m20 = message(20);
        m20.peer_id = peer_id;
        m20.text = "pinned-two".into();
        save_messages(&mut conn, &[m10, m20]).unwrap();
        set_local_message_pin(&mut conn, peer_id, 10, true, 100).unwrap();
        set_local_message_pin(&mut conn, peer_id, 20, true, 200).unwrap();
        // Evict message 10 directly to verify LEFT JOIN returns None for message.
        conn.execute(
            "DELETE FROM messages WHERE peer_id = ?1 AND id = 10",
            [peer_id],
        )
        .unwrap();

        let pins = list_local_message_pins(&conn, peer_id).unwrap();
        assert_eq!(pins.len(), 2);
        assert_eq!(pins[0].message_id, 20);
        assert_eq!(pins[0].message.as_ref().unwrap().text, "pinned-two");
        assert_eq!(pins[1].message_id, 10);
        assert!(pins[1].message.is_none());

        let plan: Vec<String> = conn
            .prepare(&format!(
                "EXPLAIN QUERY PLAN SELECT lmp.peer_id, lmp.message_id, lmp.pinned_at, {}
                 FROM local_message_pins lmp
                 LEFT JOIN messages m ON m.peer_id = lmp.peer_id AND m.id = lmp.message_id
                 WHERE lmp.peer_id = ?1
                 ORDER BY lmp.pinned_at DESC, lmp.message_id DESC",
                message_columns!()
            ))
            .unwrap()
            .query_map([peer_id], |r| r.get::<_, String>(3))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        let joined = plan.join(" | ");
        assert!(
            joined.contains("local_message_pins_order") || joined.contains("SEARCH lmp"),
            "unexpected query plan: {joined}"
        );
        assert!(
            !joined.contains("USE TEMP B-TREE FOR ORDER BY"),
            "unexpected temp sort in pin query plan: {joined}"
        );
    }

    #[test]
    fn channel_feed_uses_covering_peer_date_index_and_skips_non_channel_rows() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let ch1 = CHANNEL_ID_CEILING - 1;
        let ch2 = CHANNEL_ID_CEILING - 2;
        save_dialogs(
            &mut conn,
            0,
            &[
                DialogRow {
                    id: 7,
                    kind: "user".into(),
                    ..dialog(7, "Private")
                },
                DialogRow {
                    id: ch1,
                    kind: "channel".into(),
                    ..dialog(ch1, "Channel One")
                },
                DialogRow {
                    id: ch2,
                    kind: "channel".into(),
                    ..dialog(ch2, "Channel Two")
                },
            ],
            false,
        )
        .unwrap();

        let mut rows = Vec::new();
        for i in 1..=200 {
            rows.push(MessageRow {
                peer_id: 7,
                date: 1000 + i64::from(i),
                ..message(i)
            });
        }
        for i in 1..=5 {
            rows.push(MessageRow {
                peer_id: ch1,
                date: 500 + i64::from(i) * 10,
                ..message(i)
            });
            rows.push(MessageRow {
                peer_id: ch2,
                date: 505 + i64::from(i) * 10,
                ..message(i)
            });
        }
        save_messages(&mut conn, &rows).unwrap();

        let plan: Vec<String> = conn
            .prepare(
                "EXPLAIN QUERY PLAN
                 SELECT date, id FROM messages INDEXED BY messages_live_by_peer_date
                 WHERE peer_id = ?1 AND deleted = 0
                   AND date <= COALESCE(?2, 9223372036854775807)
                   AND (?2 IS NULL OR (date, id, peer_id) < (?2, ?3, ?4))
                 ORDER BY date DESC, id DESC
                 LIMIT ?5",
            )
            .unwrap()
            .query_map(
                params![ch1, Some(600i64), Some(5i32), Some(ch1), 10i64],
                |r| r.get::<_, String>(3),
            )
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        let joined = plan.join(" | ");
        assert!(
            joined.contains("messages_live_by_peer_date"),
            "expected messages_live_by_peer_date index in plan: {joined}"
        );
        assert!(
            !joined.contains("USE TEMP B-TREE FOR ORDER BY"),
            "unexpected temp sort in channel feed keyset plan: {joined}"
        );

        let page1 = load_channel_feed(&conn, 4, None, None, None, None, false).unwrap();
        assert_eq!(page1.len(), 4);
        assert_eq!(
            page1
                .iter()
                .map(|p| (p.peer_id, p.message.date, p.message.id))
                .collect::<Vec<_>>(),
            vec![(ch2, 555, 5), (ch1, 550, 5), (ch2, 545, 4), (ch1, 540, 4),]
        );
        let last = page1.last().unwrap();
        let page2 = load_channel_feed(
            &conn,
            4,
            Some(last.message.date),
            Some(last.message.id),
            Some(last.peer_id),
            None,
            false,
        )
        .unwrap();
        assert_eq!(
            page2
                .iter()
                .map(|p| (p.peer_id, p.message.date, p.message.id))
                .collect::<Vec<_>>(),
            vec![(ch2, 535, 3), (ch1, 530, 3), (ch2, 525, 2), (ch1, 520, 2),]
        );
    }

    #[test]
    fn trim_cutoff_preserves_media_path_deleted_and_exempt_span() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let mut rows: Vec<MessageRow> = (1..=8).map(message).collect();
        // Row 2 has preserved media_path and must never be evicted.
        rows[1].media_path = Some("cached/2.jpg".into());
        save_messages(&mut conn, &rows).unwrap();
        // Row 1 is anti-delete and must never be evicted.
        mark_messages_deleted(&mut conn, None, &[1]).unwrap();

        // Cap = 4, exempt = [3]. Keep newest 3 non-exempt media_path IS NULL rows (6, 7, 8).
        // Evict 4 and 5; spare 1 (deleted=1), 2 (media_path), and 3 (exempt).
        trim_live_messages_except(&conn, 7, 4, Some("[3]")).unwrap();
        let remaining_live: Vec<i32> = conn
            .prepare("SELECT id FROM messages WHERE peer_id = 7 AND deleted = 0 ORDER BY id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(remaining_live, [2, 3, 6, 7, 8]);
        assert!(get_message(&conn, 7, 1).unwrap().deleted);
    }

    #[test]
    fn translations_cache_eviction_uses_created_at_index() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        let plan: Vec<String> = conn
            .prepare(
                "EXPLAIN QUERY PLAN
                 SELECT rowid FROM translations_cache ORDER BY created_at DESC, rowid DESC LIMIT 5000",
            )
            .unwrap()
            .query_map([], |r| r.get::<_, String>(3))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        let joined = plan.join(" | ");
        assert!(
            joined.contains("translations_cache_created_at"),
            "expected translations_cache_created_at index in plan: {joined}"
        );
        assert!(
            !joined.contains("USE TEMP B-TREE FOR ORDER BY"),
            "unexpected temp sort in translations eviction plan: {joined}"
        );
    }
}
