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
    /// Target of a "textUrl", or the user ID of a "mentionName".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    // Skipped (not null) when absent, so the wire type is `string`, optional.
    #[ts(optional)]
    pub target: Option<String>,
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
        export_protected INTEGER,
        topic_id INTEGER,
        edit_date INTEGER,
        local_rev INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (peer_id, id)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS message_tombstones (
        peer_id INTEGER NOT NULL,
        message_id INTEGER NOT NULL,
        deleted_at INTEGER NOT NULL,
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
        initial_synced INTEGER NOT NULL DEFAULT 0);";

/// First position of the range where removed rows are parked during a full
/// resync. Incoming live dialogs fill positions densely from 0, and
/// `position` is the primary key: without the reserve a live dialog landing
/// on a removed row's position would displace the locally kept row.
const REMOVED_POSITION_BASE: i64 = 1_000_000_000;

/// Runs a dialog row and its durable side tables atomically both for a
/// standalone command and inside the update engine's outer batch transaction.
/// `Connection::transaction` needs `&mut`, which batch replay deliberately
/// does not have; the autocommit check provides the same boundary dynamically.
fn atomic_write(conn: &Connection, write: impl FnOnce(&Connection) -> rusqlite::Result<()>) -> rusqlite::Result<()> {
    if !conn.is_autocommit() {
        return write(conn);
    }
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
    write(&tx)?;
    tx.commit()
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
    let max_pos: i64 =
        conn.query_row("SELECT COALESCE(MAX(position), 0) FROM dialogs", [], |row| row.get(0))?;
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
    conn.query_row(
        "SELECT COALESCE(MAX(position) + 1, 0) FROM dialogs WHERE position < ?1",
        [REMOVED_POSITION_BASE],
        |row| row.get(0),
    )
}

/// Snapshot of every dialog's current `live_rev` captured BEFORE fetching a server page/generation.
/// Pages and final reconciliation compare `dialogs.live_rev` against this fence so unchanged dialogs
/// refresh cleanly from the server (#014) while concurrent live updates/new dialogs are never clobbered.
pub fn dialog_live_revs(conn: &Connection) -> rusqlite::Result<std::collections::HashMap<i64, i64>> {
    let mut stmt = conn.prepare_cached("SELECT peer_id, live_rev FROM dialogs")?;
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
    row: &MessageRow,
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
    let title_val = if !title.is_empty() {
        title
    } else if !row.sender_name.is_empty() && peer_id > 0 {
        &row.sender_name
    } else {
        ""
    };
    conn.prepare_cached(
        "INSERT OR IGNORE INTO dialogs
            (position, peer_id, kind, title, last_text, last_date, last_outgoing,
             unread, unread_mark, pinned, server_pinned, server_pin_order, archived,
             photo_id, read_outbox, read_inbox_max_id, unread_reactions,
             last_id, muted, mute_until, contact, bot, last_sender_id, last_reply_to_id,
             removed, ghost_read, local_pin_order, live_rev)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, 0, 0, 0, 0, 0, ?8, 0, 0, 0, ?9, 0, 0, 0, 0, ?10, ?11, 0, 0, 0, 1)",
    )?
    .execute(params![
        pos,
        peer_id,
        kind_val,
        title_val,
        row.text,
        row.date,
        row.outgoing,
        photo_id,
        row.id,
        row.sender_id,
        row.reply_to_id,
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
pub fn set_dialog_archived(conn: &Connection, peer_id: i64, archived: bool) -> rusqlite::Result<()> {
    conn.prepare_cached(
        "UPDATE dialogs SET archived = ?2, live_rev = live_rev + 1 WHERE peer_id = ?1",
    )?
    .execute(params![peer_id, archived])?;
    Ok(())
}

/// Updates a dialog's notification mute expiration timestamp (UpdateNotifySettings, #022/#081).
pub fn set_dialog_mute_until(conn: &Connection, peer_id: i64, mute_until: i64) -> rusqlite::Result<()> {
    let now = unix_now();
    let muted = mute_until > now;
    conn.prepare_cached(
        "UPDATE dialogs SET muted = ?2, mute_until = ?3, live_rev = live_rev + 1 WHERE peer_id = ?1",
    )?
    .execute(params![peer_id, muted, mute_until.max(0)])?;
    Ok(())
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
            let muted = muted_flag && (mute_until == 0 || mute_until > now);
            out.insert(peer_id, (archived, muted));
        }
    }
    Ok(out)
}

/// Writes one server row without REPLACE's double-UNIQUE delete semantics.
/// Existing peers and position owners are moved in two phases, so moving p1
/// onto p3's occupied position cannot silently delete p3.
/// `expected_live_rev`: `None` unconditionally refreshes live fields (legacy reset);
/// `Some(rev)` refreshes live fields iff `dialogs.live_rev = rev` (no concurrent live mutation, #014).
fn save_dialog_row(
    conn: &Connection,
    position: i64,
    row: &DialogRow,
    expected_live_rev: Option<i64>,
) -> rusqlite::Result<()> {
    let old_position = dialog_position(conn, row.id)?;
    let occupant = dialog_at_position(conn, position)?;
    if old_position != Some(position) {
        if old_position.is_some() {
            let temporary: i64 = conn.query_row(
                "SELECT COALESCE(MIN(position), 0) - 1 FROM dialogs",
                [],
                |row| row.get(0),
            )?;
            conn.prepare_cached("UPDATE dialogs SET position = ?2 WHERE peer_id = ?1")?
                .execute(params![row.id, temporary])?;
        }
        if let Some(occupant) = occupant.filter(|occupant| *occupant != row.id) {
            // Swap into the peer's genuinely free old live slot when possible;
            // a parked removed position is never assigned to a live peer.
            let destination = match old_position {
                Some(old) if old >= 0 && old < REMOVED_POSITION_BASE => old,
                _ => first_free_dialog_position(conn)?,
            };
            conn.prepare_cached("UPDATE dialogs SET position = ?2 WHERE peer_id = ?1")?
                .execute(params![occupant, destination])?;
        }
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
    conn.prepare_cached(
        "INSERT INTO dialogs
            (position, peer_id, kind, title, last_text, last_date, last_outgoing,
             unread, unread_mark, pinned, server_pinned, server_pin_order, archived, photo_id, read_outbox,
             read_inbox_max_id, unread_reactions, last_id, muted, mute_until, contact, bot,
             last_sender_id, last_reply_to_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?21, ?9, ?9, ?25, ?10, ?11, ?12, ?22, ?13, ?14, ?15, ?23, ?16, ?17, ?19, ?20)
         ON CONFLICT(peer_id) DO UPDATE SET
             position = excluded.position,
             kind = excluded.kind,
             title = excluded.title,
             last_text = CASE WHEN (?18 = 1 OR dialogs.live_rev = ?24) THEN excluded.last_text ELSE dialogs.last_text END,
             last_date = CASE WHEN (?18 = 1 OR dialogs.live_rev = ?24) THEN excluded.last_date ELSE dialogs.last_date END,
             last_outgoing = CASE WHEN (?18 = 1 OR dialogs.live_rev = ?24) THEN excluded.last_outgoing ELSE dialogs.last_outgoing END,
             unread = CASE WHEN (?18 = 1 OR dialogs.live_rev = ?24) THEN excluded.unread ELSE dialogs.unread END,
             unread_mark = CASE WHEN (?18 = 1 OR dialogs.live_rev = ?24) THEN excluded.unread_mark ELSE dialogs.unread_mark END,
             pinned = CASE WHEN (?18 = 1 OR dialogs.live_rev = ?24) THEN excluded.pinned ELSE dialogs.pinned END,
             server_pinned = CASE WHEN (?18 = 1 OR dialogs.live_rev = ?24) THEN excluded.server_pinned ELSE dialogs.server_pinned END,
             server_pin_order = CASE WHEN (?18 = 1 OR dialogs.live_rev = ?24) THEN excluded.server_pin_order ELSE dialogs.server_pin_order END,
             archived = CASE WHEN (?18 = 1 OR dialogs.live_rev = ?24) THEN excluded.archived ELSE dialogs.archived END,
             photo_id = excluded.photo_id,
             read_outbox = CASE WHEN (?18 = 1 OR dialogs.live_rev = ?24) THEN MAX(dialogs.read_outbox, excluded.read_outbox) ELSE dialogs.read_outbox END,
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
             local_pin_order = 0",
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
    save_dialogs_with_pins_impl(conn, start, rows, preserve_removed, unlimited_pins, false, None)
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
         WHERE peer_id IN (SELECT peer_id FROM ghost_read_peers)",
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
            let mut cur_stmt = tx.prepare_cached("SELECT peer_id, live_rev FROM dialogs WHERE removed = 0")?;
            let rows = cur_stmt
                .query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            for (peer_id, rev) in rows {
                let initial = start_revs.get(&peer_id).copied().unwrap_or(0);
                if rev > initial {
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
        tx.execute("DELETE FROM dialogs WHERE peer_id NOT IN (SELECT peer_id FROM _seen_dialogs)", [])?;
        for table in ["local_pins", "ghost_read_peers"] {
            tx.execute(&format!("DELETE FROM {table} WHERE peer_id NOT IN (SELECT peer_id FROM _seen_dialogs)"), [])?;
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
    let rows: Vec<(i64, bool, i64)> = {
        let mut stmt =
            tx.prepare("SELECT peer_id, removed, position FROM dialogs ORDER BY position, peer_id")?;
        stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
            .collect::<rusqlite::Result<_>>()?
    };
    // Removed rows must land ABOVE every live position. Using the running live
    // count collides when a removed row sorts before/between live rows (a later
    // live row would reuse a position already given to a removed row → UNIQUE
    // failure rolls back the whole reconcile). Precompute the live total.
    let total_live = rows.iter().filter(|(_, is_removed, _)| !*is_removed).count() as i64;
    let mut live = 0_i64;
    let mut removed = 0_i64;
    let mut already_canonical = true;
    let mut targets = Vec::with_capacity(rows.len());
    for &(peer_id, is_removed, current_position) in &rows {
        let position = if is_removed {
            let position = total_live + removed;
            removed += 1;
            position
        } else {
            let position = live;
            live += 1;
            position
        };
        if current_position != position {
            already_canonical = false;
        }
        targets.push((peer_id, position));
    }
    if !already_canonical {
        // The position update is prepared ONCE outside both loops (a cached
        // statement re-prepared per row churned the statement cache).
        let mut set_position =
            tx.prepare_cached("UPDATE dialogs SET position = ?2 WHERE peer_id = ?1")?;
        for (index, (peer_id, _)) in targets.iter().enumerate() {
            // Stage far above both normal and reserved positions before compacting.
            set_position.execute(params![peer_id, 2_000_000_000_i64 + index as i64])?;
        }
        for (peer_id, position) in &targets {
            set_position.execute(params![peer_id, position])?;
        }
    }
    project_dialog_pins(&tx, unlimited_pins)?;
    tx.commit()
}

const FORGET_CHAT_TABLES: &[&str] = &[
    "messages",
    "message_tombstones",
    "dialogs",
    "edited_message",
    "read_receipts",
    "last_seen",
    "ghost_exceptions",
    "ghost_typing_exceptions",
    "ghost_read_peers",
    "local_pins",
    "local_message_pins",
    "local_channels",
    "peer_export_policy",
    "translations_cache",
    "outgoing_queue",
    "peer_purge_holds",
];

fn archive_chat_ops(conn: &Connection, peer_id: i64) -> rusqlite::Result<()> {
    conn.prepare_cached(
        "UPDATE dialogs SET removed = 1, archived = 1, unread = 0, unread_mark = 0, unread_reactions = 0, ghost_read = 0, pinned = 0, local_pin_order = 0, live_rev = live_rev + 1 WHERE peer_id = ?1",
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
        tx.execute(&format!("DELETE FROM {table} WHERE peer_id = ?1"), [peer_id])?;
    }
    tx.commit()
}

/// Atomically clears or archives a chat AND purges its queued outgoing jobs in
/// a single SQLite transaction, returning `(topic_id, random_ids)` for each purged
/// row so the caller can clean up staged files after commit.
pub fn clear_or_archive_chat_with_outbox(
    conn: &mut Connection,
    peer_id: i64,
    keep_cached: bool,
) -> rusqlite::Result<Vec<(Option<i32>, Vec<i64>)>> {
    let tx = conn.transaction()?;
    let purged = {
        let mut stmt = tx.prepare_cached(
            "SELECT topic_id, random_ids FROM outgoing_queue WHERE peer_id = ?1 ORDER BY id",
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
            Ok((topic_id, ids))
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    if keep_cached {
        tx.execute("DELETE FROM outgoing_queue WHERE peer_id = ?1", [peer_id])?;
        tx.execute("DELETE FROM peer_purge_holds WHERE peer_id = ?1", [peer_id])?;
        archive_chat_ops(&tx, peer_id)?;
    } else {
        for table in FORGET_CHAT_TABLES {
            tx.execute(&format!("DELETE FROM {table} WHERE peer_id = ?1"), [peer_id])?;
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
            let changed = conn.prepare_cached(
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
    let rows: Vec<(i64, i64)> = {
        let mut stmt = conn.prepare_cached(
            "SELECT peer_id, position
             FROM dialogs
             WHERE removed = 0 AND archived = 0
             ORDER BY pinned DESC,
                      CASE WHEN pinned = 1 THEN position ELSE -last_date END ASC,
                      position ASC,
                      peer_id ASC",
        )?;
        stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?
    };
    if rows.is_empty() {
        return Ok(());
    }
    let mut already_canonical = true;
    for (idx, &(_, pos)) in rows.iter().enumerate() {
        if pos != idx as i64 {
            already_canonical = false;
            break;
        }
    }
    if already_canonical {
        return Ok(());
    }
    let target_len = rows.len() as i64;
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
    let mut set_pos = conn.prepare_cached("UPDATE dialogs SET position = ?2 WHERE peer_id = ?1")?;
    if !conflicting.is_empty() {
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
    let stage_base: i64 = conn
        .query_row("SELECT COALESCE(MAX(position), 0) FROM dialogs", [], |row| {
            row.get::<_, i64>(0)
        })?
        .max(2_000_000_000_i64)
        .saturating_add(1);
    for (idx, &(peer_id, _)) in rows.iter().enumerate() {
        set_pos.execute(params![peer_id, stage_base.saturating_add(idx as i64)])?;
    }
    for (idx, &(peer_id, _)) in rows.iter().enumerate() {
        set_pos.execute(params![peer_id, idx as i64])?;
    }
    Ok(())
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
    let ids: Vec<String> = rows.iter().map(|row| row.id.to_string()).collect();
    let sql = format!(
        "SELECT peer_id, pinned, server_pinned, server_pin_order, local_pin_order FROM dialogs WHERE peer_id IN ({})",
        ids.join(",")
    );
    let mut stmt = conn.prepare(&sql)?;
    let states: std::collections::HashMap<i64, (bool, bool, i32, i32)> = stmt
        .query_map([], |row| {
            Ok((row.get(0)?, (row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)))
        })?
        .collect::<rusqlite::Result<_>>()?;
    for row in rows {
        if let Some(&(pinned, server_pinned, server_pin_order, local_pin_order)) = states.get(&row.id) {
            row.pinned = pinned;
            row.server_pinned = server_pinned;
            row.server_pin_order = server_pin_order;
            row.local_pin_order = local_pin_order;
        }
    }
    Ok(())
}

/// Lists all locally pinned messages for `peer_id` newest-pin first, resolving
/// cached message details when available (`None` if evicted from cache).
pub fn list_local_message_pins(
    conn: &Connection,
    peer_id: i64,
) -> rusqlite::Result<Vec<LocalMessagePin>> {
    let mut stmt = conn.prepare_cached(
        "SELECT peer_id, message_id, pinned_at
         FROM local_message_pins
         WHERE peer_id = ?1
         ORDER BY pinned_at DESC, message_id DESC",
    )?;
    let rows = stmt
        .query_map([peer_id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, i32>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    rows.into_iter()
        .map(|(peer_id, message_id, pinned_at)| {
            let message = get_message_checked(conn, peer_id, message_id)?;
            Ok(LocalMessagePin {
                peer_id,
                message_id,
                pinned_at,
                message,
            })
        })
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
}

pub fn list_local_channels(conn: &Connection) -> rusqlite::Result<Vec<LocalChannelRow>> {
    let mut stmt = conn.prepare_cached(
        "SELECT lc.peer_id, lc.access_hash, lc.username, lc.title, lc.photo_id, lc.last_msg_id,
                lc.unread_count, lc.last_text, lc.last_date, lc.added_at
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
        })
    })?
    .collect()
}

pub fn upsert_local_channel(conn: &Connection, row: &LocalChannelRow) -> rusqlite::Result<()> {
    let initial_synced: i64 = if row.last_msg_id > 0 { 1 } else { 0 };
    conn.prepare_cached(
        "INSERT INTO local_channels (
            peer_id, access_hash, username, title, photo_id,
            last_msg_id, unread_count, last_text, last_date, added_at, initial_synced)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT(peer_id) DO UPDATE SET
            access_hash = excluded.access_hash,
            username = excluded.username,
            title = excluded.title,
            photo_id = excluded.photo_id,
            last_msg_id = MAX(local_channels.last_msg_id, excluded.last_msg_id),
            last_text = CASE WHEN excluded.last_msg_id >= local_channels.last_msg_id AND excluded.last_text != '' THEN excluded.last_text ELSE local_channels.last_text END,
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

pub fn remove_local_channel(conn: &Connection, peer_id: i64) -> rusqlite::Result<()> {
    conn.prepare_cached("DELETE FROM local_channels WHERE peer_id = ?1")?
        .execute([peer_id])?;
    Ok(())
}

pub fn mark_local_channel_read(conn: &Connection, peer_id: i64) -> rusqlite::Result<()> {
    conn.prepare_cached("UPDATE local_channels SET unread_count = 0 WHERE peer_id = ?1")?
        .execute([peer_id])?;
    Ok(())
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
        .prepare_cached("SELECT last_msg_id, initial_synced FROM local_channels WHERE peer_id = ?1")?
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
            let mut exists_stmt = conn.prepare_cached(
                "SELECT 1 FROM messages WHERE peer_id = ?1 AND id = ?2 LIMIT 1",
            )?;
            let mut new_count = 0i32;
            for id in unseen {
                let already_exists = exists_stmt
                    .query_row(params![peer_id, id], |_| Ok(()))
                    .optional()?
                    .is_some();
                if !already_exists {
                    new_count += 1;
                }
            }
            new_count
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

/// Reconciles cached live posts inside a confirmed contiguous snapshot range
/// `[min_confirmed_id, +inf)` for a local channel: any cached live row whose ID
/// is absent from `present_ids` was deleted on Telegram. Respects `save_deleted`
/// (marking `deleted = 1` when anti-delete is enabled, hard-deleting otherwise)
/// and never evicts rows already marked `deleted = 1`.
pub fn reconcile_local_channel_deleted_in_tx(
    conn: &Connection,
    peer_id: i64,
    min_confirmed_id: i32,
    present_ids: &std::collections::HashSet<i32>,
    save_deleted: bool,
    now_unix: i64,
) -> rusqlite::Result<usize> {
    let mut stmt = conn.prepare_cached(
        "SELECT id FROM messages WHERE peer_id = ?1 AND id >= ?2 AND deleted = 0",
    )?;
    let cached_ids: Vec<i32> = stmt
        .query_map(params![peer_id, min_confirmed_id], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let missing: Vec<i32> = cached_ids
        .into_iter()
        .filter(|id| !present_ids.contains(id))
        .collect();
    if missing.is_empty() {
        return Ok(0);
    }
    if save_deleted {
        let mut mark = conn.prepare_cached(
            "UPDATE messages
             SET deleted = 1, deleted_at = COALESCE(deleted_at, ?3)
             WHERE peer_id = ?1 AND id = ?2 AND deleted = 0",
        )?;
        for id in &missing {
            mark.execute(params![peer_id, id, now_unix])?;
        }
    } else {
        // Consistent with `delete_messages_inner`: never hard-delete rows that carry cached
        // media_path references (mark deleted = 1 instead so saved/anti-delete media stays intact).
        let mut tomb = conn.prepare_cached(
            "INSERT OR IGNORE INTO message_tombstones (peer_id, message_id, deleted_at)
             SELECT ?1, id, ?3 FROM messages
             WHERE peer_id = ?1 AND id = ?2 AND deleted = 0 AND media_path IS NULL",
        )?;
        let mut del = conn.prepare_cached(
            "DELETE FROM messages WHERE peer_id = ?1 AND id = ?2 AND deleted = 0 AND media_path IS NULL",
        )?;
        let mut keep_media = conn.prepare_cached(
            "UPDATE messages
             SET deleted = 1, deleted_at = COALESCE(deleted_at, ?3)
             WHERE peer_id = ?1 AND id = ?2 AND deleted = 0 AND media_path IS NOT NULL",
        )?;
        for id in &missing {
            tomb.execute(params![peer_id, id, now_unix])?;
            del.execute(params![peer_id, id])?;
            keep_media.execute(params![peer_id, id, now_unix])?;
        }
    }
    let mut unpin = conn.prepare_cached(
        "DELETE FROM local_message_pins WHERE peer_id = ?1 AND message_id = ?2",
    )?;
    for id in &missing {
        unpin.execute(params![peer_id, id])?;
    }
    let latest_live: Option<(String, String, i64)> = conn
        .prepare_cached(
            "SELECT text, kind, date FROM messages
             WHERE peer_id = ?1 AND deleted = 0
             ORDER BY id DESC LIMIT 1",
        )?
        .query_row([peer_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .optional()?;
    if let Some((text, kind, date)) = latest_live {
        let preview = if text.is_empty() { kind } else { text };
        conn.prepare_cached(
            "UPDATE local_channels SET last_text = ?2, last_date = ?3 WHERE peer_id = ?1",
        )?
        .execute(params![peer_id, preview, date])?;
    } else {
        conn.prepare_cached(
            "UPDATE local_channels SET last_text = '', last_date = 0 WHERE peer_id = ?1",
        )?
        .execute([peer_id])?;
    }
    Ok(missing.len())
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

/// The chat's muted flag and title in one query: the notification path
/// needs both for every incoming message, and two round-trips would double
/// the time the shared cache connection stays locked. `None`s mean "not in
/// the cached list"; an empty title is `None` too.
pub fn muted_and_title_checked(
    conn: &Connection,
    peer_id: i64,
) -> rusqlite::Result<(Option<bool>, Option<String>)> {
    let row = conn
        .prepare_cached("SELECT muted, mute_until, title FROM dialogs WHERE peer_id = ?1")?
        .query_row([peer_id], |row| {
            Ok((
                row.get::<_, bool>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .optional()?;
    let now = unix_now();
    Ok(match row {
        Some((muted, mute_until, title)) => {
            let effective_muted = if mute_until > 0 {
                mute_until > now
            } else {
                muted
            };
            (Some(effective_muted), (!title.is_empty()).then_some(title))
        }
        None => (None, None),
    })
}

/// Compatibility form for the notification task. On a real read error it
/// suppresses the notification rather than treating the peer as unmuted.
pub fn muted_and_title(conn: &Connection, peer_id: i64) -> (Option<bool>, Option<String>) {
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

/// Records that the other side read own messages up to `max_id`.
pub fn set_read_outbox(conn: &Connection, peer_id: i64, max_id: i32) -> rusqlite::Result<()> {
    conn.prepare_cached(
        "UPDATE dialogs SET read_outbox = MAX(read_outbox, ?2), live_rev = live_rev + 1 WHERE peer_id = ?1",
    )?
    .execute(params![peer_id, max_id])?;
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
    "peer_id, kind, title, last_text, last_date, last_outgoing, unread, pinned, archived, photo_id,
     read_outbox, unread_reactions, last_id, muted, contact, bot, local_pin_order, last_sender_id,
     last_reply_to_id,
     (SELECT sender_id FROM messages
      WHERE peer_id = dialogs.peer_id AND id = dialogs.last_reply_to_id AND outgoing = 0),
     unread_mark, server_pinned, read_inbox_max_id, mute_until, server_pin_order";

pub fn load_dialogs(conn: &Connection) -> rusqlite::Result<Vec<DialogRow>> {
    let mut stmt = conn.prepare_cached(&format!(
        "SELECT {DIALOG_COLUMNS} FROM dialogs ORDER BY position"
    ))?;
    stmt.query_map([], map_dialog_row)?.collect()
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
    let mut stmt = conn.prepare_cached(&format!(
        "SELECT {DIALOG_COLUMNS} FROM dialogs ORDER BY position"
    ))?;
    let mut rows = stmt.query([])?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        let title: String = row.get(2)?;
        if title.to_lowercase().contains(&needle) {
            out.push(map_dialog_row(row)?);
            if out.len() >= max_hits {
                break;
            }
        }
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

pub(crate) fn resolve_dialog_reply_senders(conn: &Connection, rows: &mut [DialogRow]) -> rusqlite::Result<()> {
    let mut stmt = conn.prepare_cached("SELECT sender_id FROM messages WHERE peer_id = ?1 AND id = ?2 AND outgoing = 0")?;
    for row in rows.iter_mut().filter(|row| !row.last_outgoing) {
        if let Some(reply) = row.last_reply_to_id {
            row.last_reply_sender_id = stmt.query_row(params![row.id, reply], |item| item.get(0)).optional()?.flatten();
        }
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

/// Marks whether the chat's zero unread is a local ghost-mode truth the
/// server does not know about (see `save_dialogs`' resync preservation).
pub fn set_ghost_read(conn: &Connection, peer_id: i64, on: bool) -> rusqlite::Result<()> {
    atomic_write(conn, |conn| {
        conn.prepare_cached("UPDATE dialogs SET ghost_read = ?2 WHERE peer_id = ?1")?
            .execute(params![peer_id, on])?;
        // The durable side table survives multi-page resyncs (the dialogs row
        // itself may be DELETEd/upserted by a page that does not re-insert it).
        if on {
            conn.prepare_cached("INSERT OR REPLACE INTO ghost_read_peers (peer_id) VALUES (?1)")?
                .execute([peer_id])?;
        } else {
            conn.prepare_cached("DELETE FROM ghost_read_peers WHERE peer_id = ?1")?
                .execute([peer_id])?;
        }
        Ok(())
    })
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
    note_read_inbox_with_max_id(conn, peer_id, still_unread, 0)
}

/// Records an inbox read and advances `read_inbox_max_id` monotonically so replayed
/// already-read messages (`id <= max_id`) cannot fabricate false unread badges (#027).
pub fn note_read_inbox_with_max_id(
    conn: &Connection,
    peer_id: i64,
    still_unread: i32,
    max_id: i32,
) -> rusqlite::Result<()> {
    atomic_write(conn, |conn| {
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
        Ok(())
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
pub fn log_read_receipt(conn: &Connection, peer_id: i64, max_id: i64, at: i64) -> rusqlite::Result<()> {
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
pub fn read_receipts(conn: &Connection, peer_id: i64, limit: usize) -> rusqlite::Result<Vec<ReadReceipt>> {
    let mut stmt = conn.prepare_cached(
        "SELECT max_id, at FROM read_receipts WHERE peer_id = ?1 ORDER BY at DESC, rowid DESC LIMIT ?2",
    )?;
    stmt.query_map(params![peer_id, limit as i64], |row| {
        Ok(ReadReceipt { max_id: row.get(0)?, at: row.get(1)? })
    })?
    .collect()
}

/// Records a contact's online status change (AyuMode last-seen tracker).
/// A fuzzy status (recently/week/month/hidden, at=0) must not erase a
/// precise timestamp already recorded — keep the stored precise `at`.
pub fn note_last_seen(conn: &Connection, peer_id: i64, kind: &str, at: i64) -> rusqlite::Result<()> {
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
        .query_row([peer_id], |row| Ok(LastSeen { kind: row.get(0)?, at: row.get(1)? }))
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
}

/// Returns the freshest recorded activity timestamp (> 0) for `user_id`
/// across cached messages, read receipts, and last-seen records.
pub fn approximate_user_activity(
    conn: &Connection,
    user_id: i64,
) -> rusqlite::Result<Option<ApproxActivity>> {
    let mut best: Option<ApproxActivity> = None;
    let mut consider = |candidate: ApproxActivity| {
        if candidate.at > 0 && best.as_ref().is_none_or(|b| candidate.at > b.at) {
            best = Some(candidate);
        }
    };

    if let Some((at, title, kind, peer_id)) = conn
        .prepare_cached(
            "SELECT m.date, d.title, d.kind, m.peer_id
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
        });
    }

    if let Some(at) = conn
        .prepare_cached("SELECT at FROM last_seen WHERE peer_id = ?1 AND at > 0")?
        .query_row([user_id], |row| row.get::<_, i64>(0))
        .optional()?
    {
        consider(ApproxActivity {
            at,
            source: "online".to_owned(),
            chat_title: None,
        });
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
    conn.prepare_cached(
        "UPDATE dialogs SET archived = ?2, live_rev = live_rev + 1 WHERE peer_id = ?1",
    )?
    .execute(params![peer_id, archived])?;
    Ok(())
}

/// Unread messages in unmuted, unarchived dialogs: the tray and title-bar
/// number. Muted and archived chats stay out of it, exactly like the
/// frontend's own badge sum.
pub fn unread_unmuted(conn: &Connection) -> rusqlite::Result<u32> {
    let now = unix_now();
    conn.prepare_cached(
        "SELECT COALESCE(SUM(CASE WHEN unread_mark != 0 THEN MAX(unread, 1) ELSE unread END), 0) FROM dialogs
         WHERE archived = 0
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

#[derive(Clone)]
struct EditGuard {
    edited: bool,
    edit_date: Option<i64>,
    local_rev: i64,
}

fn edit_guard(conn: &Connection, peer_id: i64, id: i32) -> rusqlite::Result<Option<EditGuard>> {
    conn.prepare_cached(
        "SELECT edited, edit_date, local_rev FROM messages WHERE peer_id = ?1 AND id = ?2",
    )?
    .query_row(params![peer_id, id], |row| {
        Ok(EditGuard {
            edited: row.get(0)?,
            edit_date: row.get(1)?,
            local_rev: row.get(2)?,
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

fn is_tombstoned(conn: &Connection, peer_id: i64, id: i32) -> rusqlite::Result<bool> {
    conn.prepare_cached(
        "SELECT 1 FROM message_tombstones
         WHERE message_id = ?2
           AND (peer_id = ?1 OR (peer_id = 0 AND ?1 > ?3))",
    )?
    .exists(params![peer_id, id, CHANNEL_ID_CEILING])
}

/// Outcome of a message-save pass: which rows were actually accepted by the DB vs rejected
/// (tombstoned or stale edit), so preview updates and UI events never reflect dropped rows (#002).
pub struct SaveMessagesOutcome {
    pub accepted: Vec<MessageRow>,
    pub rejected: std::collections::HashSet<(i64, i32)>,
}

/// Live-push message save: breaks same-second `edit_date` ties by advancing `local_rev` (#004),
/// guards all fields including attachments on stale edits (#003), and returns accepted/rejected sets (#002).
pub fn save_messages_live_inner(
    conn: &Connection,
    rows: &[MessageRow],
) -> rusqlite::Result<SaveMessagesOutcome> {
    save_messages_impl(conn, rows, true, None, None)
}

/// The upsert without its own transaction, so a whole update batch can
/// replay many operations inside ONE transaction. Arrival order matters:
/// a save replayed after its deletion mark would resurrect the row
/// unflagged, so the batch buffer keeps the order it received them in.
pub fn save_messages_inner(conn: &Connection, rows: &[MessageRow]) -> rusqlite::Result<()> {
    let _ = save_messages_impl(conn, rows, false, None, None)?;
    Ok(())
}

fn save_messages_impl(
    conn: &Connection,
    rows: &[MessageRow],
    is_live: bool,
    prechecked_tombstones: Option<&std::collections::HashSet<(i64, i32)>>,
    prechecked_guards: Option<&std::collections::HashMap<(i64, i32), EditGuard>>,
) -> rusqlite::Result<SaveMessagesOutcome> {
    // Upsert: a fresh network row must not clobber the local anti-delete
    // bookkeeping (deleted, deleted_at, media_path) nor overwrite a fresher
    // cached edit or resurrect a tombstoned deletion.
    let mut stmt = conn.prepare_cached(
            "INSERT INTO messages (
                peer_id, id, sender_id, sender_name, date, text, kind, outgoing, edited,
                image_w, image_h, file_name, file_size, playable, grouped_id, reactions,
                reply_to_id, entities, web, duration, ephemeral, deleted, deleted_at, media_path, stripped,
                fwd_name, fwd_date, poll_json, poll_id, comments, replies_count, invert_media, forwards,
                reply_markup_json, rich_content_json, export_protected, topic_id, edit_date, local_rev)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16,
                     ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30, ?31, ?32, ?33, ?34, ?35, ?36, ?37, ?38, ?39)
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
                media_path = messages.media_path,
                stripped = COALESCE(excluded.stripped, messages.stripped),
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
                topic_id = COALESCE(excluded.topic_id, messages.topic_id)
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
                OR messages.topic_id IS NOT COALESCE(excluded.topic_id, messages.topic_id)",
        )?;
    let mut invalidate_tr = conn.prepare_cached(
        "DELETE FROM translations_cache
         WHERE peer_id = ?1 AND message_id = ?2
           AND EXISTS (
               SELECT 1 FROM messages m
               WHERE m.peer_id = ?1 AND m.id = ?2
                 AND (m.text IS NOT ?3 OR m.entities IS NOT ?4)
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
         WHERE peer_id = ?1 AND id = ?2",
    )?;
    let mut accepted = Vec::with_capacity(rows.len());
    let mut rejected = std::collections::HashSet::new();
    for row in rows {
        let key = (row.peer_id, row.id);
        let tombstoned = match prechecked_tombstones {
            Some(set) => set.contains(&key),
            None => is_tombstoned(conn, row.peer_id, row.id)?,
        };
        if tombstoned {
            rejected.insert(key);
            continue;
        }
        let guard = match prechecked_guards {
            Some(map) => map.get(&key).cloned(),
            None => edit_guard(conn, row.peer_id, row.id)?,
        };
        if let Some(ref g) = guard {
            if is_stale_edit_for(g, row.edited, row.edit_date, is_live) {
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
                rejected.insert(key);
                continue;
            }
        }
        let entities_json = to_json(&row.entities);
        let next_local_rev: i64 = if is_live && (row.edited || row.edit_date.is_some()) {
            guard.as_ref().map_or(1, |g| g.local_rev + 1)
        } else {
            0
        };
        invalidate_tr.execute(params![row.peer_id, row.id, row.text, entities_json])?;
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
            row.web.as_ref().map(|web| serde_json::to_string(web).unwrap_or_default()),
            row.duration,
            row.ephemeral,
            row.deleted,
            row.deleted_at,
            row.media_path,
            row.stripped,
            row.fwd_name,
            row.fwd_date,
            row.poll.as_ref().map(|poll| serde_json::to_string(poll).unwrap_or_default()),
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
        ])?;
        accepted.push(row.clone());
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
    sync_history_page_inner(conn, save, peer_id, before_id, limit, rows, None)
}

/// Like [`sync_history_page`], but the caller supplies the exclusive upper
/// bound of the reconcile span captured BEFORE the network fetch. Live
/// messages committed after that snapshot are newer than the bound and must
/// not be treated as remotely deleted (N-01).
pub fn sync_history_page_bounded(
    conn: &mut Connection,
    save: bool,
    peer_id: i64,
    before_id: Option<i32>,
    limit: usize,
    rows: &[MessageRow],
    snapshot_upper: i32,
) -> rusqlite::Result<Vec<MessageRow>> {
    sync_history_page_inner(conn, save, peer_id, before_id, limit, rows, Some(snapshot_upper))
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
            let text: String = row.get(0)?;
            let entities_json: String = row.get(1)?;
            let date: i64 = row.get(2)?;
            Ok((text, decode_entities(&entities_json), date))
        })
        .optional()
}

fn sync_history_page_inner(
    conn: &mut Connection,
    save: bool,
    peer_id: i64,
    before_id: Option<i32>,
    limit: usize,
    rows: &[MessageRow],
    snapshot_upper: Option<i32>,
) -> rusqlite::Result<Vec<MessageRow>> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    let returned_ids = rows.iter().filter(|row| row.peer_id == peer_id).map(|row| row.id);
    let upper = before_id.unwrap_or_else(|| {
        snapshot_upper.unwrap_or_else(|| {
            returned_ids
                .clone()
                .max()
                .map(|max| max.saturating_add(1))
                .unwrap_or(i32::MAX)
        })
    });
    // A short page means the server has nothing older: the span reaches the
    // start of the chat. A full page only vouches for IDs down to its oldest.
    let returned_count = returned_ids.clone().count();
    let lower = if rows.len() < limit && rows.len() == returned_count {
        0
    } else {
        returned_ids.clone().min().unwrap_or(0)
    };
    let tx = conn.transaction()?;

    // History is another way an offline edit reaches the cache. Archive the
    // previous version BEFORE reconcile/upsert, with the same noise filter as
    // the live CaptureRevision path. Everything runs in this outer tx.
    let saved_at = unix_now();
    // Only rows the server did NOT return are deletion candidates. Keeping
    // returned rows in place also lets the upsert preserve anti-delete data.
    let ids: Vec<String> = returned_ids.map(|id| id.to_string()).collect();
    let marks = ids.join(",");
    let mut snapshots: std::collections::HashMap<(i64, i32), (String, Vec<Entity>, i64)> =
        std::collections::HashMap::new();
    let mut guards: std::collections::HashMap<(i64, i32), EditGuard> =
        std::collections::HashMap::new();
    let mut tombstones: std::collections::HashSet<(i64, i32)> = std::collections::HashSet::new();
    if !ids.is_empty() {
        // Batch-read text/entities/date + edit_guard columns in ONE query instead of N+1.
        let sql = format!(
            "SELECT peer_id, id, text, entities, date, edited, edit_date, local_rev FROM messages
             WHERE peer_id = ?1 AND id IN ({marks})"
        );
        let mut stmt = tx.prepare(&sql)?;
        let iter = stmt.query_map([peer_id], |row| {
            let p: i64 = row.get(0)?;
            let id: i32 = row.get(1)?;
            let text: String = row.get(2)?;
            let entities_json: String = row.get(3)?;
            let date: i64 = row.get(4)?;
            let edited: bool = row.get(5)?;
            let edit_date: Option<i64> = row.get(6)?;
            let local_rev: i64 = row.get(7)?;
            Ok((
                (p, id),
                (text, decode_entities(&entities_json), date),
                EditGuard {
                    edited,
                    edit_date,
                    local_rev,
                },
            ))
        })?;
        for item in iter {
            let (key, snap, guard) = item?;
            snapshots.insert(key, snap);
            guards.insert(key, guard);
        }
        // Batch-read tombstones for the incoming page in ONE query instead of N+1.
        let tomb_sql = format!(
            "SELECT message_id FROM message_tombstones
             WHERE (peer_id = ?1 OR (peer_id = 0 AND ?1 > ?2))
               AND message_id IN ({marks})"
        );
        let mut tomb_stmt = tx.prepare(&tomb_sql)?;
        let tomb_iter = tomb_stmt.query_map(params![peer_id, CHANNEL_ID_CEILING], |row| {
            row.get::<_, i32>(0)
        })?;
        for id in tomb_iter {
            tombstones.insert((peer_id, id?));
        }
    }
    for row in rows {
        let key = (row.peer_id, row.id);
        let tombstoned = if row.peer_id == peer_id {
            tombstones.contains(&key)
        } else {
            let t = is_tombstoned(&tx, row.peer_id, row.id)?;
            if t {
                tombstones.insert(key);
            }
            t
        };
        if tombstoned {
            continue;
        }
        let guard = if row.peer_id == peer_id {
            guards.get(&key).cloned()
        } else {
            let g = edit_guard(&tx, row.peer_id, row.id)?;
            if let Some(ref found) = g {
                guards.insert(key, found.clone());
            }
            g
        };
        if let Some(guard) = guard {
            if is_stale_edit_for(&guard, row.edited, row.edit_date, false) {
                continue;
            }
        }
        let fallback;
        let existing = if row.peer_id == peer_id {
            snapshots.get(&key)
        } else {
            fallback = revision_snapshot(&tx, row.peer_id, row.id)?;
            fallback.as_ref()
        };
        if let Some((text, entities, date)) = existing {
            if text != &row.text || entities != &row.entities {
                save_revision(
                    &tx,
                    row.peer_id,
                    row.id,
                    text,
                    &to_json(entities),
                    *date,
                    saved_at,
                )?;
            }
        }
    }

    let absent = if ids.is_empty() {
        String::new()
    } else {
        format!(" AND id NOT IN ({marks})")
    };
    let absent_pins = if ids.is_empty() {
        String::new()
    } else {
        format!(" AND message_id NOT IN ({marks})")
    };
    let missing_ids: Vec<i32> = {
        let mut stmt = tx.prepare(&format!(
            "SELECT id FROM messages
             WHERE peer_id = ?1 AND id >= ?2 AND id < ?3 AND deleted = 0{absent}"
        ))?;
        let mut out = Vec::new();
        let rows = stmt.query_map(params![peer_id, lower, upper], |row| row.get::<_, i32>(0))?;
        for r in rows {
            out.push(r?);
        }
        out
    };
    if !missing_ids.is_empty() {
        reconcile_deleted_unread(&tx, Some(peer_id), &missing_ids)?;
    }
    if save {
        tx.execute(
            &format!(
                "UPDATE messages SET deleted = 1, deleted_at = COALESCE(deleted_at, ?4)
                 WHERE peer_id = ?1 AND id >= ?2 AND id < ?3{absent}"
            ),
            params![peer_id, lower, upper, saved_at],
        )?;
    } else {
        tx.execute(
            &format!(
                "INSERT OR IGNORE INTO message_tombstones (peer_id, message_id, deleted_at)
                 SELECT ?1, id, ?4 FROM messages
                 WHERE peer_id = ?1 AND id >= ?2 AND id < ?3 AND media_path IS NULL
                   AND deleted = 0{absent}"
            ),
            params![peer_id, lower, upper, saved_at],
        )?;
        tx.execute(
            &format!(
                "DELETE FROM messages
                 WHERE peer_id = ?1 AND id >= ?2 AND id < ?3 AND media_path IS NULL
                   AND deleted = 0{absent}"
            ),
            params![peer_id, lower, upper],
        )?;
        // A preserved file is a local-only capability. Even with anti-delete
        // off, its chip must leave the LIVE set instead of reappearing later.
        tx.execute(
            &format!(
                "UPDATE messages SET deleted = 1, deleted_at = COALESCE(deleted_at, ?4)
                 WHERE peer_id = ?1 AND id >= ?2 AND id < ?3 AND media_path IS NOT NULL{absent}"
            ),
            params![peer_id, lower, upper, saved_at],
        )?;
    }
    tx.execute(
        "DELETE FROM message_tombstones WHERE (peer_id = ?1 OR peer_id = 0) AND deleted_at < ?2",
        params![peer_id, saved_at.saturating_sub(7 * 86_400)],
    )?;
    tx.execute(
        &format!(
            "DELETE FROM local_message_pins
             WHERE peer_id = ?1 AND message_id >= ?2 AND message_id < ?3{absent_pins}"
        ),
        params![peer_id, lower, upper],
    )?;
    let _ = save_messages_impl(&tx, rows, false, Some(&tombstones), Some(&guards))?;

    // Make room OUTSIDE the requested IDs. This keeps the cache bounded while
    // guaranteeing that the just-fetched oldest/middle page survives its own
    // trim and can be read back atomically by the caller.
    trim_live_messages_except(&tx, peer_id, LIVE_MESSAGE_CAP, rows)?;
    let page = load_messages(&tx, peer_id, before_id, limit)?;
    tx.commit()?;
    Ok(page)
}

/// How many LIVE messages one chat keeps in the cache. Older ones are
/// refetched from Telegram when the user scrolls back; anti-delete rows
/// (deleted = 1) are exempt — they can never be fetched again.
const LIVE_MESSAGE_CAP: usize = 5000;

/// Whether `count` LIVE rows fit `cap`. A plain `cap as i64` wraps a cap beyond
/// `i64::MAX` into a negative bound (and `cap - 1` wraps the threshold too);
/// `try_from` treats such a cap as unbounded, so the fast path trims nothing.
fn live_count_fits(count: i64, cap: usize) -> bool {
    i64::try_from(cap).map_or(true, |cap| count <= cap)
}

fn trim_live_messages_except(
    conn: &Connection,
    peer_id: i64,
    cap: usize,
    requested: &[MessageRow],
) -> rusqlite::Result<()> {
    if requested.is_empty() {
        return trim_live_messages(conn, peer_id, cap);
    }
    // Fast path BEFORE building marks / counting exempt rows: when ALL live
    // rows fit the cap, live-minus-exempt <= cap-exempt = other_cap, so the
    // impl below would delete nothing. The early exit is conservative.
    if live_count_fits(live_message_count(conn, peer_id)?, cap) {
        return Ok(());
    }
    let ids: Vec<String> = requested.iter().map(|row| row.id.to_string()).collect();
    let marks = ids.join(",");
    let exempt_live: i64 = conn.query_row(
        &format!(
            "SELECT count(*) FROM messages
             WHERE peer_id = ?1 AND deleted = 0 AND id IN ({marks})"
        ),
        [peer_id],
        |row| row.get(0),
    )?;
    let other_cap = cap.saturating_sub(usize::try_from(exempt_live).unwrap_or(usize::MAX));
    trim_live_messages_impl(conn, peer_id, other_cap, &marks)
}

/// Drops the oldest live rows above the per-chat budget. The threshold is
/// the cap-th newest live id (OFFSET cap-1), so exactly `cap` live rows
/// remain; with fewer rows the subquery is NULL and nothing is deleted.
/// Anti-delete rows are NEVER touched: their text and preserved media exist
/// only here.
pub fn trim_live_messages(conn: &Connection, peer_id: i64, cap: usize) -> rusqlite::Result<()> {
    // Fast path: the whole live set already fits the budget, so there is
    // nothing to trim. Skips the OFFSET cap-1 threshold scan and the DELETE.
    if live_count_fits(live_message_count(conn, peer_id)?, cap) {
        return Ok(());
    }
    trim_live_messages_impl(conn, peer_id, cap, "")
}

/// Number of LIVE rows in one chat's cache. Static SQL, so it is safe to
/// keep in the statement cache. Anti-delete rows (deleted = 1) never count
/// toward the live budget.
fn live_message_count(conn: &Connection, peer_id: i64) -> rusqlite::Result<i64> {
    conn.prepare_cached("SELECT count(*) FROM messages WHERE peer_id = ?1 AND deleted = 0")?
        .query_row([peer_id], |row| row.get(0))
}

fn trim_live_messages_impl(
    conn: &Connection,
    peer_id: i64,
    cap: usize,
    excluded_marks: &str,
) -> rusqlite::Result<()> {
    let excluded = if excluded_marks.is_empty() {
        String::new()
    } else {
        format!(" AND id NOT IN ({excluded_marks})")
    };
    // A dynamic NOT IN list is unique per history page: caching it would
    // evict hot static statements from the 64-slot cache. Only the static
    // (empty-excluded) SQL is safe to cache.
    let cacheable = excluded_marks.is_empty();
    if cap == 0 {
        let sql = format!(
            "DELETE FROM messages WHERE peer_id = ?1 AND deleted = 0 AND media_path IS NULL{excluded}"
        );
        if cacheable {
            conn.prepare_cached(&sql)?.execute([peer_id])?;
        } else {
            conn.prepare(&sql)?.execute([peer_id])?;
        }
        return Ok(());
    }
    let sql = format!(
        "DELETE FROM messages WHERE peer_id = ?1 AND deleted = 0 AND media_path IS NULL{excluded}
         AND id < (SELECT id FROM messages WHERE peer_id = ?1 AND deleted = 0 AND media_path IS NULL{excluded}
                   ORDER BY id DESC LIMIT 1 OFFSET ?2)"
    );
    if cacheable {
        conn.prepare_cached(&sql)?.execute(params![peer_id, (cap - 1) as i64])?;
    } else {
        conn.prepare(&sql)?.execute(params![peer_id, (cap - 1) as i64])?;
    }
    Ok(())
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
) -> rusqlite::Result<()> {
    if ids.is_empty() {
        return Ok(());
    }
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
    let mut q_newer_incoming = conn.prepare_cached(
        "SELECT COUNT(*) FROM messages
         WHERE peer_id = ?1 AND deleted = 0 AND outgoing = 0 AND id > ?2",
    )?;
    let mut check_candidate = |peer_id: i64, msg_id: i32, unread: i32, read_max: i32| -> rusqlite::Result<()> {
        let is_unread = if read_max > 0 {
            msg_id > read_max
        } else {
            let newer: i64 = q_newer_incoming.query_row(params![peer_id, msg_id], |r| r.get(0))?;
            newer < i64::from(unread)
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
                let mut found = Vec::new();
                for r in rows {
                    found.push(r?);
                }
                for (p, mid, unread, read_max) in found {
                    check_candidate(p, mid, unread, read_max)?;
                }
            }
        }
    }
    if !counts.is_empty() {
        let mut dec = conn.prepare_cached(
            "UPDATE dialogs SET unread = MAX(0, unread - ?2), live_rev = live_rev + 1 WHERE peer_id = ?1",
        )?;
        for (peer_id, delta) in counts {
            dec.execute(params![peer_id, delta])?;
        }
    }
    Ok(())
}

/// The marking without its own transaction (batch replay; see
/// `save_messages_inner` for why order matters).
pub fn mark_messages_deleted_inner(
    conn: &Connection,
    channel_peer_id: Option<i64>,
    ids: &[i32],
) -> rusqlite::Result<()> {
    reconcile_deleted_unread(conn, channel_peer_id, ids)?;
    let now = unix_now();
    let mut in_channel = conn.prepare_cached(
        "UPDATE messages SET deleted = 1, deleted_at = ?3
         WHERE peer_id = ?1 AND id = ?2 AND deleted = 0",
    )?;
    let mut elsewhere = conn.prepare_cached(
        "UPDATE messages SET deleted = 1, deleted_at = ?3
         WHERE id = ?1 AND peer_id > ?2 AND deleted = 0",
    )?;
    let mut unpin_in_channel = conn.prepare_cached(
        "DELETE FROM local_message_pins WHERE peer_id = ?1 AND message_id = ?2",
    )?;
    let mut unpin_elsewhere = conn.prepare_cached(
        "DELETE FROM local_message_pins WHERE message_id = ?1 AND peer_id > ?2",
    )?;
    for id in ids {
        match channel_peer_id {
            Some(peer_id) => {
                in_channel.execute(params![peer_id, id, now])?;
                unpin_in_channel.execute(params![peer_id, id])?;
            }
            None => {
                elsewhere.execute(params![id, CHANNEL_ID_CEILING, now])?;
                unpin_elsewhere.execute(params![id, CHANNEL_ID_CEILING])?;
            }
        };
    }
    Ok(())
}

/// Removes messages Telegram reported as deleted. Deletions outside channels
/// arrive without a chat, only with account-wide message IDs. With
/// `save = true` (anti-delete) the rows are flagged instead of dropped.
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
pub fn delete_messages_inner(
    conn: &Connection,
    channel_peer_id: Option<i64>,
    ids: &[i32],
) -> rusqlite::Result<()> {
    reconcile_deleted_unread(conn, channel_peer_id, ids)?;
    let now = unix_now();
    let mut tomb_in_channel = conn.prepare_cached(
        "INSERT OR IGNORE INTO message_tombstones (peer_id, message_id, deleted_at)
         SELECT ?1, ?2, ?3
         WHERE NOT EXISTS (
             SELECT 1 FROM messages
             WHERE peer_id = ?1 AND id = ?2 AND (media_path IS NOT NULL OR deleted = 1)
         )",
    )?;
    let mut tomb_elsewhere = conn.prepare_cached(
        "INSERT OR IGNORE INTO message_tombstones (peer_id, message_id, deleted_at)
         SELECT peer_id, ?1, ?3 FROM messages
         WHERE id = ?1 AND peer_id > ?2 AND media_path IS NULL AND deleted = 0",
    )?;
    let mut tomb_elsewhere_wildcard = conn.prepare_cached(
        "INSERT OR IGNORE INTO message_tombstones (peer_id, message_id, deleted_at)
         SELECT 0, ?1, ?3
         WHERE NOT EXISTS (
             SELECT 1 FROM messages
             WHERE id = ?1 AND peer_id > ?2 AND (media_path IS NOT NULL OR deleted = 1)
         )",
    )?;
    let mut in_channel =
        conn.prepare_cached("DELETE FROM messages WHERE peer_id = ?1 AND id = ?2 AND media_path IS NULL AND deleted = 0")?;
    let mut elsewhere =
        conn.prepare_cached("DELETE FROM messages WHERE id = ?1 AND peer_id > ?2 AND media_path IS NULL AND deleted = 0")?;
    let mut keep_in_channel = conn.prepare_cached(
        "UPDATE messages SET deleted = 1, deleted_at = COALESCE(deleted_at, ?3)
         WHERE peer_id = ?1 AND id = ?2 AND media_path IS NOT NULL",
    )?;
    let mut keep_elsewhere = conn.prepare_cached(
        "UPDATE messages SET deleted = 1, deleted_at = COALESCE(deleted_at, ?3)
         WHERE id = ?1 AND peer_id > ?2 AND media_path IS NOT NULL",
    )?;
    let mut unpin_in_channel = conn.prepare_cached(
        "DELETE FROM local_message_pins WHERE peer_id = ?1 AND message_id = ?2",
    )?;
    let mut unpin_elsewhere = conn.prepare_cached(
        "DELETE FROM local_message_pins WHERE message_id = ?1 AND peer_id > ?2",
    )?;
    let mut untranslate_in_channel = conn.prepare_cached(
        "DELETE FROM translations_cache WHERE peer_id = ?1 AND message_id = ?2",
    )?;
    let mut untranslate_elsewhere = conn.prepare_cached(
        "DELETE FROM translations_cache WHERE message_id = ?1 AND peer_id > ?2",
    )?;
    let mut refresh_dialog = conn.prepare_cached(
        "UPDATE dialogs SET (last_id, last_text, last_date, last_outgoing, last_sender_id, last_reply_to_id) = (
             SELECT COALESCE(m.id, 0),
                    COALESCE(m.text, ''),
                    COALESCE(m.date, 0),
                    COALESCE(m.outgoing, 0),
                    COALESCE(m.sender_id, 0),
                    m.reply_to_id
             FROM (SELECT 1) LEFT JOIN messages AS m
               ON m.peer_id = dialogs.peer_id AND m.deleted = 0
             ORDER BY m.id DESC LIMIT 1
         ),
         live_rev = live_rev + 1
         WHERE last_id = ?1 AND
               (peer_id = ?2 OR (?2 IS NULL AND peer_id > ?3))",
    )?;
    for id in ids {
        match channel_peer_id {
            Some(peer_id) => {
                tomb_in_channel.execute(params![peer_id, id, now])?;
                in_channel.execute(params![peer_id, id])?;
                keep_in_channel.execute(params![peer_id, id, now])?;
                unpin_in_channel.execute(params![peer_id, id])?;
                untranslate_in_channel.execute(params![peer_id, id])?;
            }
            None => {
                tomb_elsewhere.execute(params![id, CHANNEL_ID_CEILING, now])?;
                tomb_elsewhere_wildcard.execute(params![id, CHANNEL_ID_CEILING, now])?;
                elsewhere.execute(params![id, CHANNEL_ID_CEILING])?;
                keep_elsewhere.execute(params![id, CHANNEL_ID_CEILING, now])?;
                unpin_elsewhere.execute(params![id, CHANNEL_ID_CEILING])?;
                untranslate_elsewhere.execute(params![id, CHANNEL_ID_CEILING])?;
            }
        };
        refresh_dialog.execute(params![id, channel_peer_id, CHANNEL_ID_CEILING])?;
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
    let map_feed_row = |row: &rusqlite::Row<'_>| {
        let message = map_message_row(row)?;
        let peer_id = message.peer_id;
        let peer_title: String = row.get(37)?;
        let peer_photo_id: Option<String> = row.get(38)?;
        let is_local: bool = row.get::<_, i64>(39)? != 0;
        Ok(FeedPost {
            peer_id,
            peer_title,
            peer_photo_id,
            is_local,
            message,
        })
    };
    if let Some(before_date) = before_date {
        let mut stmt = conn.prepare_cached(
            "SELECT m.id, m.peer_id, m.sender_id, m.sender_name, m.date, m.text, m.kind, m.outgoing, m.edited,
                    m.image_w, m.image_h, m.file_name, m.file_size, m.playable, m.grouped_id, m.reactions,
                    m.reply_to_id, m.entities, m.web, m.duration, m.ephemeral, m.deleted, m.deleted_at,
                    m.media_path, m.stripped, m.fwd_name, m.fwd_date, m.poll_json,
                    m.comments, m.replies_count, m.invert_media, m.forwards, m.reply_markup_json, m.rich_content_json, m.export_protected, m.topic_id, m.edit_date,
                    COALESCE(d.title, lc.title, m.sender_name) AS feed_title,
                    COALESCE(d.photo_id, CAST(lc.photo_id AS TEXT)) AS feed_photo_id,
                    CASE WHEN d.peer_id IS NULL THEN 1 ELSE 0 END AS feed_is_local
             FROM messages m
             LEFT JOIN dialogs d ON d.peer_id = m.peer_id AND d.kind = 'channel' AND (?6 = 1 OR d.archived = 0)
             LEFT JOIN local_channels lc
               ON lc.peer_id = m.peer_id
              AND NOT EXISTS (
                  SELECT 1 FROM dialogs d2 WHERE d2.peer_id = m.peer_id AND d2.kind = 'channel'
              )
             WHERE m.deleted = 0
               AND (d.peer_id IS NOT NULL OR lc.peer_id IS NOT NULL)
               AND m.date <= ?1
               AND (
                 m.date < ?1
                 OR (?2 IS NOT NULL AND m.date = ?1 AND m.id < ?2)
                 OR (?2 IS NOT NULL AND ?3 IS NOT NULL AND m.date = ?1 AND m.id = ?2 AND m.peer_id < ?3)
               )
               AND (?4 IS NULL OR m.peer_id = ?4)
             ORDER BY m.date DESC, m.id DESC, m.peer_id DESC
             LIMIT ?5",
        )?;
        stmt.query_map(
            params![before_date, before_id, before_peer_id, peer_id, clamped as i64, archived_flag],
            map_feed_row,
        )?
        .collect()
    } else {
        let mut stmt = conn.prepare_cached(
            "SELECT m.id, m.peer_id, m.sender_id, m.sender_name, m.date, m.text, m.kind, m.outgoing, m.edited,
                    m.image_w, m.image_h, m.file_name, m.file_size, m.playable, m.grouped_id, m.reactions,
                    m.reply_to_id, m.entities, m.web, m.duration, m.ephemeral, m.deleted, m.deleted_at,
                    m.media_path, m.stripped, m.fwd_name, m.fwd_date, m.poll_json,
                    m.comments, m.replies_count, m.invert_media, m.forwards, m.reply_markup_json, m.rich_content_json, m.export_protected, m.topic_id, m.edit_date,
                    COALESCE(d.title, lc.title, m.sender_name) AS feed_title,
                    COALESCE(d.photo_id, CAST(lc.photo_id AS TEXT)) AS feed_photo_id,
                    CASE WHEN d.peer_id IS NULL THEN 1 ELSE 0 END AS feed_is_local
             FROM messages m
             LEFT JOIN dialogs d ON d.peer_id = m.peer_id AND d.kind = 'channel' AND (?3 = 1 OR d.archived = 0)
             LEFT JOIN local_channels lc
               ON lc.peer_id = m.peer_id
              AND NOT EXISTS (
                  SELECT 1 FROM dialogs d2 WHERE d2.peer_id = m.peer_id AND d2.kind = 'channel'
              )
             WHERE m.deleted = 0
               AND (d.peer_id IS NOT NULL OR lc.peer_id IS NOT NULL)
               AND (?1 IS NULL OR m.peer_id = ?1)
             ORDER BY m.date DESC, m.id DESC, m.peer_id DESC
             LIMIT ?2",
        )?;
        stmt.query_map(
            params![peer_id, clamped as i64, archived_flag],
            map_feed_row,
        )?
        .collect()
    }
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
    let mut stmt = conn.prepare_cached(
        "SELECT id, peer_id, sender_id, sender_name, date, text, kind, outgoing, edited,
                image_w, image_h, file_name, file_size, playable, grouped_id, reactions, reply_to_id, entities, web, duration,
                ephemeral, deleted, deleted_at, media_path, stripped, fwd_name, fwd_date, poll_json,
                comments, replies_count, invert_media, forwards, reply_markup_json, rich_content_json, export_protected, topic_id, edit_date
         FROM messages WHERE peer_id = ?1 AND id < ?2 ORDER BY id DESC LIMIT ?3",
    )?;
    let bound = before_id.map_or(i64::from(i32::MAX) + 1, i64::from);
    let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
    stmt.query_map(
        params![peer_id, bound, limit_i64],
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
        "SELECT id, peer_id, sender_id, sender_name, date, text, kind, outgoing, edited,
                image_w, image_h, file_name, file_size, playable, grouped_id, reactions, reply_to_id, entities, web, duration,
                ephemeral, deleted, deleted_at, media_path, stripped, fwd_name, fwd_date, poll_json,
                comments, replies_count, invert_media, forwards, reply_markup_json, rich_content_json, export_protected, topic_id, edit_date
         FROM messages WHERE peer_id = ?1 AND topic_id = ?2 AND id < ?3 ORDER BY id DESC LIMIT ?4",
    )?;
    let bound = before_id.map_or(i64::from(i32::MAX) + 1, i64::from);
    stmt.query_map(
        params![peer_id, topic_id, bound, clamped],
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
        "SELECT id, peer_id, sender_id, sender_name, date, text, kind, outgoing, edited,
                image_w, image_h, file_name, file_size, playable, grouped_id, reactions, reply_to_id, entities, web, duration,
                ephemeral, deleted, deleted_at, media_path, stripped, fwd_name, fwd_date, poll_json,
                comments, replies_count, invert_media, forwards, reply_markup_json, rich_content_json, export_protected, topic_id, edit_date
         FROM messages WHERE peer_id = ?1 AND topic_id = ?2 AND deleted = 1 AND id >= ?3 AND id < ?4
         ORDER BY id DESC LIMIT 100",
    )?;
    let bound = before_id.map_or(i64::from(i32::MAX) + 1, i64::from);
    stmt.query_map(
        params![peer_id, topic_id, min_id, bound],
        map_message_row,
    )?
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
    val.as_str()
        .map_err(|err| rusqlite::Error::FromSqlConversionFailure(idx, val.data_type(), Box::new(err)))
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
    Ok(MessageRow {
        id: row.get(0)?,
        peer_id: row.get(1)?,
        sender_id: row.get(2)?,
        sender_name: row.get(3)?,
        date: row.get(4)?,
        text: row.get(5)?,
        kind: row.get(6)?,
        outgoing: row.get(7)?,
        edited: row.get(8)?,
        image_w: row.get(9)?,
        image_h: row.get(10)?,
        file_name: row.get(11)?,
        file_size: row.get(12)?,
        playable: row.get(13)?,
        grouped_id: row.get(14)?,
        reactions: decode_reactions(row_str(row, 15)?),
        reply_to_id: row.get(16)?,
        entities: decode_entities(row_str(row, 17)?),
        web: decode_optional_json(row, 18)?,
        duration: row.get(19)?,
        ephemeral: row.get(20)?,
        deleted: row.get(21)?,
        deleted_at: row.get(22)?,
        media_path: row.get(23)?,
        stripped: row.get(24)?,
        fwd_name: row.get(25)?,
        fwd_date: row.get(26)?,
        poll: decode_optional_json(row, 27)?,
        comments: row.get(28)?,
        replies_count: row.get(29)?,
        invert_media: row.get(30)?,
        forwards: row.get(31)?,
        inline_keyboard: decode_optional_json(row, 32)?,
        rich_content: decode_optional_json(row, 33)?,
        export_protected: row.get(34)?,
        topic_id: row.get(35)?,
        edit_date: row.get(36)?,
    })
}

/// One cached message by its primary key. `Ok(None)` is a genuine cache miss;
/// SQL and decode failures remain errors instead of impersonating one.
pub fn get_message_checked(conn: &Connection, peer_id: i64, id: i32) -> rusqlite::Result<Option<MessageRow>> {
    conn.prepare_cached(
        "SELECT id, peer_id, sender_id, sender_name, date, text, kind, outgoing, edited,
                image_w, image_h, file_name, file_size, playable, grouped_id, reactions, reply_to_id, entities, web, duration,
                ephemeral, deleted, deleted_at, media_path, stripped, fwd_name, fwd_date, poll_json,
                comments, replies_count, invert_media, forwards, reply_markup_json, rich_content_json, export_protected, topic_id, edit_date
         FROM messages WHERE peer_id = ?1 AND id = ?2",
    )?
    .query_row(params![peer_id, id], map_message_row)
    .optional()
}

/// The full album membership currently known to the local account, scoped
/// to this peer. A trimmed or standalone message still has its own disk key.
pub(crate) fn album_media_cache_ids(conn: &Connection, peer_id: i64, id: i32) -> rusqlite::Result<Vec<i32>> {
    let mut query = conn.prepare_cached(
        "SELECT id FROM messages
         WHERE peer_id = ?1 AND id > 0 AND grouped_id = (
             SELECT NULLIF(grouped_id, '') FROM messages WHERE peer_id = ?1 AND id = ?2
         ) ORDER BY id",
    )?;
    let mut ids = query.query_map(params![peer_id, id], |row| row.get(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if ids.is_empty() {
        ids.push(id);
    }
    Ok(ids)
}

pub(crate) fn export_policy(conn: &Connection, peer_id: i64, id: i32) -> rusqlite::Result<(Option<bool>, Option<bool>)> {
    conn.query_row(
        "SELECT (SELECT protected FROM peer_export_policy WHERE peer_id = ?1),
                (SELECT export_protected FROM messages WHERE peer_id = ?1 AND id = ?2)",
        params![peer_id, id], |row| Ok((row.get(0)?, row.get(1)?)),
    )
}

pub(crate) fn set_peer_export_policy(conn: &Connection, peer_id: i64, protected: bool) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO peer_export_policy(peer_id, protected) VALUES(?1, ?2)
         ON CONFLICT(peer_id) DO UPDATE SET protected = excluded.protected
         WHERE protected IS NOT excluded.protected",
        params![peer_id, protected],
    )?;
    Ok(())
}

pub(crate) fn set_message_export_policy(conn: &Connection, peer_id: i64, id: i32, protected: bool) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE messages SET export_protected = ?3 WHERE peer_id = ?1 AND id = ?2 AND export_protected IS NOT ?3",
        params![peer_id, id, protected],
    )?;
    Ok(())
}

pub fn message_read_at(conn: &Connection, peer_id: i64, message_id: i64) -> rusqlite::Result<Option<i64>> {
    conn.prepare_cached(
        "SELECT MIN(at) FROM read_receipts WHERE peer_id = ?1 AND max_id >= ?2",
    )?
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
    let placeholders: String = (0..unique.len())
        .map(|idx| format!("?{}", idx + 2))
        .collect::<Vec<_>>()
        .join(",");
    let sql = format!(
        "SELECT id, sender_id, sender_name, outgoing, text, kind, deleted
         FROM messages
         WHERE peer_id = ?1 AND id IN ({placeholders})"
    );
    let mut stmt = conn.prepare(&sql)?;
    let query_params = std::iter::once(rusqlite::types::Value::Integer(peer_id)).chain(
        unique
            .into_iter()
            .map(|id| rusqlite::types::Value::Integer(i64::from(id))),
    );
    stmt.query_map(rusqlite::params_from_iter(query_params), |row| {
        let raw_text: String = row.get(4)?;
        Ok(QuotePreview {
            id: row.get(0)?,
            sender_id: row.get(1)?,
            sender_name: row.get(2)?,
            outgoing: row.get(3)?,
            text: compact_quote_text(&raw_text),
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
            "INSERT INTO edited_message (peer_id, message_id, text, entities, date, saved_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        )?
        .execute(params![peer_id, message_id, text, entities_json, date, saved_at])?;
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
        let Some((old_text, old_entities, old_date)) = revision_snapshot(conn, peer_id, message_id)?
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
        .execute(params![peer_id, message_id, new_text, to_json(new_entities)])?;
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
        conn.prepare_cached(
            "UPDATE dialogs SET last_text = ?2, last_date = ?3, last_outgoing = 1, last_id = ?4, live_rev = live_rev + 1
             WHERE peer_id = ?1 AND last_id <= ?4",
        )?
        .execute(params![peer_id, new_text, old_date, message_id])?;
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
        "SELECT text, entities, date, saved_at FROM edited_message
         WHERE peer_id = ?1 AND message_id = ?2 ORDER BY saved_at DESC, rowid DESC",
    )?;
    stmt.query_map(params![peer_id, message_id], |row| {
        Ok(Revision {
            text: row.get(0)?,
            entities: decode_entities(&row.get::<_, String>(1)?),
            date: row.get(2)?,
            saved_at: row.get(3)?,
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
    conn.execute(
        "INSERT OR REPLACE INTO translations_cache
         (peer_id, message_id, target_lang, provider, text, entities, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![peer_id, message_id, target_lang, provider, text, serialized, created_at],
    )?;
    if TR_SAVE_COUNT.fetch_add(1, std::sync::atomic::Ordering::Relaxed) % 64 == 63 {
        let _ = conn.execute(
            "DELETE FROM translations_cache
             WHERE rowid NOT IN (
                 SELECT rowid FROM translations_cache ORDER BY created_at DESC, rowid DESC LIMIT 5000
             )",
            [],
        );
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
            save_dialogs(&mut conn, 0, &[DialogRow {
                last_id: 2,
                last_text: "latest".into(),
                ..dialog(1, "group")
            }], false).unwrap();
            save_messages(&mut conn, &[
                MessageRow { peer_id: 1, sender_id: Some(111), outgoing: false, ..message(1) },
                MessageRow { peer_id: 1, sender_id: Some(222), outgoing: false, reply_to_id: Some(1), ..message(2) },
            ]).unwrap();
            conn.execute_batch("ALTER TABLE dialogs DROP COLUMN last_sender_id;
                ALTER TABLE dialogs DROP COLUMN last_reply_to_id;").unwrap();
            if version == 32 {
                conn.execute_batch("ALTER TABLE messages DROP COLUMN rich_content_json;").unwrap();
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
        save_dialogs(&mut conn, 0, &[dialog(1, "a"), dialog(2, "b"), dialog(3, "c")], false).unwrap();
        set_local_pin(&conn, 1, true).unwrap();
        set_local_pin(&conn, 2, true).unwrap();

        // A server page where 3 is pinned server-side and 1/2 are not.
        let page = vec![
            DialogRow { pinned: false, ..dialog(1, "a") },
            DialogRow { pinned: false, ..dialog(2, "b") },
            DialogRow { pinned: true, ..dialog(3, "c") },
        ];
        save_dialogs_with_pins(&mut conn, 0, &page, false, true).unwrap();
        let rows = load_dialogs(&conn).unwrap();
        let find = |id: i64| rows.iter().find(|d| d.id == id).unwrap().clone();
        assert!(find(1).pinned && find(2).pinned, "local pins survive the full resync");
        assert_eq!(find(1).local_pin_order, 1);
        assert_eq!(find(2).local_pin_order, 2);
        // #011: server pins remain visible alongside local pins in unlimited mode!
        assert!(find(3).pinned && find(3).server_pinned, "server pins coexist in unlimited mode");
        assert_eq!(find(3).local_pin_order, 0);

        // An incremental page preserves them just the same.
        save_dialogs_with_pins(&mut conn, 3, &[DialogRow { pinned: false, ..dialog(1, "a") }], false, true).unwrap();
        let rows = load_dialogs(&conn).unwrap();
        assert!(rows.iter().find(|d| d.id == 1).unwrap().pinned);

        // Mode off: server pins remain pinned; local-only pins hide without deleting local_pins.
        save_dialogs_with_pins(&mut conn, 0, &page, false, false).unwrap();
        let rows = load_dialogs(&conn).unwrap();
        let find2 = |id: i64| rows.iter().find(|d| d.id == id).unwrap().clone();
        assert!(!find2(1).pinned && !find2(2).pinned && find2(3).pinned);
        assert_eq!(find2(1).local_pin_order, 1, "local_pins side table survives mode toggle");
    }

    #[test]
    fn local_pin_order_increments_and_unpin_clears() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(1, "a"), dialog(2, "b"), dialog(3, "c"), dialog(4, "d")], false).unwrap();
        set_local_pin(&conn, 1, true).unwrap();
        set_local_pin(&conn, 2, true).unwrap();
        set_local_pin(&conn, 3, true).unwrap();
        let order = |id: i64| load_dialogs(&conn).unwrap().iter().find(|d| d.id == id).unwrap().local_pin_order;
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
                DialogRow { pinned: true, server_pinned: true, ..dialog(1, "srv1") },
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
        let r3 = load_dialogs(&conn).unwrap().into_iter().find(|d| d.id == 3).unwrap();
        assert_eq!(r3.local_pin_order, 0);
        assert!(r3.server_pinned && r3.pinned);

        // Server unpin on peer 2 (which is local-only) keeps effective pinned in unlimited mode.
        set_server_pin_with_mode(&conn, 2, false, true).unwrap();
        let r2 = load_dialogs(&conn).unwrap().into_iter().find(|d| d.id == 2).unwrap();
        assert!(!r2.server_pinned && r2.local_pin_order > 0 && r2.pinned);

        // Stale generation page fetched BEFORE a live server pin cannot overwrite it.
        let pre_revs = dialog_live_revs(&conn).unwrap();
        set_server_pin_with_mode(&conn, 4, true, true).unwrap();
        save_dialogs_generation_page_with_revs(
            &mut conn,
            0,
            &[DialogRow { pinned: false, server_pinned: false, ..dialog(4, "plain4") }],
            false,
            true,
            &pre_revs,
        )
        .unwrap();
        let r4 = load_dialogs(&conn).unwrap().into_iter().find(|d| d.id == 4).unwrap();
        assert!(r4.server_pinned && r4.pinned, "stale page must not wipe newer server pin");
    }

    #[test]
    fn load_dialogs_bounded_returns_top_n_in_position_order() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(1, "a"), dialog(2, "b"), dialog(3, "c")], false).unwrap();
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
        assert!(load_dialogs(&conn).unwrap().iter().find(|d| d.id == 2).unwrap().pinned);
        set_server_pin(&conn, 2, false).unwrap();
        assert!(!load_dialogs(&conn).unwrap().iter().find(|d| d.id == 2).unwrap().pinned);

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
        save_dialogs(&mut conn, 1, &[DialogRow { unread: 5, ..dialog(2, "b") }], false).unwrap();
        let rows = load_dialogs(&conn).unwrap();
        let two = rows.iter().find(|d| d.id == 2).unwrap();
        assert_eq!(two.unread, 0, "the ghost zero survives the page gap");
        // A new message clears the marker in BOTH stores.
        bump_unread(&conn, 2, 1).unwrap();
        save_dialogs(&mut conn, 0, &[dialog(1, "a"), DialogRow { unread: 7, ..dialog(2, "b") }], false).unwrap();
        let rows = load_dialogs(&conn).unwrap();
        assert_eq!(rows.iter().find(|d| d.id == 2).unwrap().unread, 7);
    }

    #[test]
    fn local_pins_survive_a_multi_page_resync_in_both_modes() {
        for preserve in [false, true] {
            let db = store::open(":memory:").unwrap();
            let mut conn = db.lock().unwrap();
            save_dialogs(&mut conn, 0, &[dialog(1, "a"), dialog(2, "b"), dialog(3, "c")], preserve).unwrap();
            set_local_pin(&conn, 3, true).unwrap();
            // Page 1 of the resync does not return the pinned chat (DELETE
            // mode removes its row; preserve mode provisionally marks it).
            save_dialogs_with_pins(&mut conn, 0, &[dialog(1, "a"), dialog(2, "b")], preserve, true).unwrap();
            // Page 2 returns it with no server pin.
            save_dialogs_with_pins(&mut conn, 2, &[dialog(3, "c")], preserve, true).unwrap();
            let rows = load_dialogs(&conn).unwrap();
            let three = rows.iter().find(|d| d.id == 3).unwrap();
            assert!(three.pinned, "preserve={preserve}: the pin survives the page gap");
            assert_eq!(three.local_pin_order, 1);
        }
    }

    #[test]
    fn parking_survives_a_hole_in_the_reserved_range() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(1, "a"), dialog(2, "b"), dialog(3, "c"), dialog(4, "d")], true).unwrap();
        // An interrupted full resync: everything removed and parked, the
        // finalize never ran.
        save_dialogs(&mut conn, 0, &[], true).unwrap();
        // The user forgets one removed chat — a hole in the reserved range.
        forget_chat(&mut conn, 4).unwrap();
        // The next preserve-resync must park the remaining three without a
        // UNIQUE collision (the old single-phase move failed permanently).
        save_dialogs(&mut conn, 0, &[dialog(5, "e")], true).unwrap();
        let removed: i64 = conn
            .query_row("SELECT COUNT(*) FROM dialogs WHERE removed = 1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(removed, 3);
        let live: i64 = conn
            .query_row("SELECT COUNT(*) FROM dialogs WHERE removed = 0 AND peer_id = 5", [], |r| r.get(0))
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
        let ghosts: i64 = conn.query_row("SELECT COUNT(*) FROM ghost_read_peers", [], |r| r.get(0)).unwrap();
        let pins: i64 = conn.query_row("SELECT COUNT(*) FROM local_pins", [], |r| r.get(0)).unwrap();
        assert_eq!((ghosts, pins), (0, 0), "the side rows die with the chat");
        // A returning chat is neither silenced nor re-pinned by stale markers.
        save_dialogs_with_pins(&mut conn, 0, &[DialogRow { unread: 4, ..dialog(1, "a") }], false, true).unwrap();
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
            kept.iter().any(|m| m.id == 1 && m.media_path.as_deref() == Some("/kept.jpg")),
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
            export_protected: None,
            topic_id: None,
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
        ).unwrap();

        assert_eq!(album_media_cache_ids(&conn, 7, 6).unwrap(), vec![5, 6]);
        assert_eq!(album_media_cache_ids(&conn, 7, 10).unwrap(), vec![10]);
        assert_eq!(album_media_cache_ids(&conn, 7, 11).unwrap(), vec![11]);
    }

    #[test]
    fn export_policy_persists_known_flags_without_approving_unknown_messages() {
        let mut conn = Connection::open_in_memory().unwrap();
        store::ensure_migrated(&mut conn).unwrap();
        let row = message(1);
        save_messages(&mut conn, &[row.clone()]).unwrap();
        set_peer_export_policy(&conn, row.peer_id, false).unwrap();
        assert_eq!(export_policy(&conn, row.peer_id, row.id).unwrap(), (Some(false), None));

        set_message_export_policy(&conn, row.peer_id, row.id, true).unwrap();
        save_messages(&mut conn, &[row.clone()]).unwrap();
        assert_eq!(export_policy(&conn, row.peer_id, row.id).unwrap(), (Some(false), Some(true)));
        assert_eq!(get_message_checked(&conn, row.peer_id, row.id).unwrap().unwrap().export_protected, Some(true));
        assert_eq!(export_policy(&conn, row.peer_id + 1, row.id).unwrap(), (None, None));

        forget_chat(&mut conn, row.peer_id).unwrap();
        assert_eq!(export_policy(&conn, row.peer_id, row.id).unwrap(), (None, None));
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
            load_dialogs(conn).unwrap().into_iter().map(|d| d.title).collect()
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
            conn.query_row("SELECT removed FROM dialogs WHERE peer_id = ?1", [id], |row| row.get(0))
                .unwrap()
        };
        assert_eq!(removed_of(&conn, 1), 1, "a chat the server dropped is kept");
        assert_eq!(removed_of(&conn, 2), 1, "the previously flagged row keeps its flag");
        assert!(rows.iter().find(|row| row.id == 2).unwrap().archived);

        // Finalize settles the survivors: archived, quiet, behind the live list.
        finalize_removed_positions(&mut conn, 0).unwrap();
        let rows = load_dialogs(&conn).unwrap();
        assert!(rows.iter().all(|row| row.archived && row.unread == 0));

        // A chat the server returned again is live: the flag resets.
        save_dialogs(&mut conn, 0, &[dialog(2, "b")], true).unwrap();
        assert_eq!(removed_of(&conn, 2), 0, "a dialog back from the server is live again");
        assert_eq!(removed_of(&conn, 1), 1, "the still-vanished chat stays kept");

        // Caching off: the same resync purges everything like before.
        save_dialogs(&mut conn, 0, &[], false).unwrap();
        assert!(load_dialogs(&conn).unwrap().is_empty());
    }

    #[test]
    fn vanished_chat_keeps_its_data() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let chat = DialogRow { last_text: "important history".into(), unread: 4, ..dialog(7, "keep me") };
        save_dialogs(&mut conn, 0, &[chat], false).unwrap();

        // Deleted on another device: the full resync simply lacks the chat.
        save_dialogs(&mut conn, 0, &[], true).unwrap();
        finalize_removed_positions(&mut conn, 0).unwrap();
        let rows = load_dialogs(&conn).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].title, "keep me");
        assert_eq!(rows[0].last_text, "important history");
        assert_eq!(rows[0].unread, 0, "a kept removed chat stops counting unread");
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
            conn.query_row("SELECT removed FROM dialogs WHERE peer_id = ?1", [id], |row| row.get(0))
                .unwrap()
        };
        assert_eq!(removed_of(&conn, 1), 0, "a returned chat is live immediately");
        assert_eq!(removed_of(&conn, 2), 1, "provisional mark while the resync is in flight");

        // The next complete resync returns both chats: both are live again.
        save_dialogs(&mut conn, 0, &[dialog(1, "a"), dialog(2, "b")], true).unwrap();
        finalize_removed_positions(&mut conn, 2).unwrap();
        let rows = load_dialogs(&conn).unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|row| !row.archived), "no chat stays provisionally removed");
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
        let titles: Vec<String> =
            load_dialogs(&conn).unwrap().into_iter().map(|d| d.title).collect();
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
        assert_eq!(ids(&load_messages(&conn, 7, Some(7), 4).unwrap()), [6, 5, 4, 3]);
        assert!(load_messages(&conn, 8, None, 4).unwrap().is_empty());
    }

    #[test]
    fn remote_deletions_respect_the_two_id_spaces() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let channel = -1_000_000_000_123;
        let in_chat = |peer_id: i64, id: i32| MessageRow { peer_id, ..message(id) };
        save_messages(
            &mut conn,
            &[in_chat(7, 5), in_chat(8, 6), in_chat(channel, 5), in_chat(channel, 6)],
        )
        .unwrap();

        // No chat given: only non-channel messages with that ID go.
        delete_messages(&mut conn, false, None, &[5]).unwrap();
        assert!(load_messages(&conn, 7, None, 9).unwrap().is_empty());
        assert_eq!(ids(&load_messages(&conn, 8, None, 9).unwrap()), [6]);
        assert_eq!(ids(&load_messages(&conn, channel, None, 9).unwrap()), [6, 5]);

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
                DialogRow { unread: 2, muted: false, ..dialog(1, "a") },
                DialogRow { unread: 5, muted: true, ..dialog(2, "b") },
                DialogRow { unread: 0, muted: false, ..dialog(3, "c") },
                DialogRow { unread: 7, archived: true, ..dialog(4, "d") },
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
        save_dialogs(&mut conn, 0, &[dialog(1, "a"), DialogRow { unread: 0, ..dialog(2, "b") }], false)
            .unwrap();

        // Marking an empty chat unread counts one; a busy chat keeps its count.
        mark_dialog_unread(&conn, 2, true).unwrap();
        mark_dialog_unread(&conn, 1, true).unwrap();
        let rows = load_dialogs(&conn).unwrap();
        assert_eq!(rows.iter().find(|row| row.id == 2).unwrap().unread, 1);
        assert_eq!(rows.iter().find(|row| row.id == 1).unwrap().unread, 3);

        // Unmarking clears.
        mark_dialog_unread(&conn, 1, false).unwrap();
        assert_eq!(load_dialogs(&conn).unwrap().iter().find(|row| row.id == 1).unwrap().unread, 0);

        // An explicit unread mark outranks ghost suppression: without this the
        // next page pass would zero the badge again.
        set_ghost_read(&conn, 1, true).unwrap();
        mark_dialog_unread(&conn, 1, true).unwrap();
        let ghost_rows: i64 = conn
            .query_row("SELECT COUNT(*) FROM ghost_read_peers WHERE peer_id = 1", [], |row| row.get(0))
            .unwrap();
        assert_eq!(ghost_rows, 0, "an explicit unread mark clears the ghost marker");
        // A page snapshot with a remaining count must survive: only the ghost
        // pass could have zeroed it, and that pass no longer applies.
        save_dialogs(
            &mut conn,
            0,
            &[DialogRow { unread: 2, ..dialog(1, "a") }],
            true,
        )
        .unwrap();
        assert_eq!(
            load_dialogs(&conn).unwrap().iter().find(|row| row.id == 1).unwrap().unread,
            2
        );
    }

    /// The batch replay invariant: operations apply in arrival order. A
    /// save BEFORE its mark ends flagged; the reverse order (mark finds no
    /// row, save inserts unflagged) is exactly the resurrection the buffer
    /// order prevents.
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
        assert!(!load_messages(&conn, 7, None, 1).unwrap()[0].deleted);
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
        let server_page = [dialog(1, "a"), DialogRow { unread: 5, ..dialog(2, "b") }];
        save_dialogs(&mut conn, 0, &server_page, false).unwrap();
        let rows = load_dialogs(&conn).unwrap();
        let two = rows.iter().find(|row| row.id == 2).unwrap();
        assert_eq!(two.unread, 0, "the ghost-read badge stays cleared");
        let flagged: i64 = conn
            .query_row("SELECT ghost_read FROM dialogs WHERE peer_id = 2", [], |row| row.get(0))
            .unwrap();
        assert_eq!(flagged, 1, "the marker survives the resync");
        assert_eq!(rows.iter().find(|row| row.id == 1).unwrap().unread, 3);
        save_dialogs(&mut conn, 0, &server_page, true).unwrap();
        assert_eq!(
            load_dialogs(&conn).unwrap().iter().find(|row| row.id == 2).unwrap().unread,
            0,
            "preservation also holds with chat caching on"
        );

        // An incremental page (start > 0) recreates the row via OR REPLACE
        // too — the marker must survive it, not only full resyncs.
        save_dialogs(&mut conn, 5, &[DialogRow { unread: 9, ..dialog(2, "b") }], false).unwrap();
        assert_eq!(
            load_dialogs(&conn).unwrap().iter().find(|row| row.id == 2).unwrap().unread,
            0,
            "incremental pages keep the ghost-read zero"
        );

        // A real read receipt clears the marker: server values apply again.
        set_ghost_read(&conn, 2, false).unwrap();
        save_dialogs(&mut conn, 0, &server_page, false).unwrap();
        assert_eq!(
            load_dialogs(&conn).unwrap().iter().find(|row| row.id == 2).unwrap().unread,
            5
        );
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
            .query_row("SELECT ghost_read FROM dialogs WHERE peer_id = 1", [], |row| row.get(0))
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
            .query_row("SELECT COUNT(*) FROM ghost_read_peers WHERE peer_id = 1", [], |row| row.get(0))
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
            .query_row("SELECT ghost_read FROM dialogs WHERE peer_id = 1", [], |row| row.get(0))
            .unwrap();
        assert_eq!(flagged, 0);
    }

    #[test]
    fn load_removed_returns_only_kept_chats_in_order() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(1, "a"), dialog(2, "b"), dialog(3, "c")], false).unwrap();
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
        save_messages(&mut conn, &[msg]).unwrap();

        let act = approximate_user_activity(&conn, uid).unwrap().unwrap();
        assert_eq!(act.at, 1000);
        assert_eq!(act.source, "group");
        assert_eq!(act.chat_title.as_deref(), Some("Dev Chat"));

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
        assert_eq!(ids(&load_messages(&conn, 7, None, 20).unwrap()), [10, 8, 7, 5]);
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
            save_messages(&mut conn, &[message(4)]).unwrap();
            let page = [message(3), message(2), message(1)];
            sync_history_page(&mut conn, save, 7, None, 3, &page).unwrap();
            let rows = load_messages(&conn, 7, None, 10).unwrap();
            let live = rows.iter().find(|r| r.id == 4).expect("live row survives");
            assert!(!live.deleted, "save={save}: live row must not be flagged");
        }
    }

    #[test]
    fn bounded_history_sync_spares_live_rows_after_an_empty_snapshot() {
        // The snapshot was empty (ceiling 1); a live message arrives before the
        // empty page commits. Even an empty reconcile must not reach it.
        for save in [true, false] {
            let db = store::open(":memory:").unwrap();
            let mut conn = db.lock().unwrap();
            save_messages(&mut conn, &[message(4)]).unwrap();
            sync_history_page_bounded(&mut conn, save, 7, None, 3, &[], 1).unwrap();
            let rows = load_messages(&conn, 7, None, 10).unwrap();
            let live = rows.iter().find(|r| r.id == 4).expect("live row survives");
            assert!(!live.deleted, "save={save}: live row must not be flagged");
        }
    }

    #[test]
    fn ephemeral_flag_roundtrips() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        // A TTL photo is flagged ephemeral; the flag must survive the disk
        // round trip like any other ordinary message field.
        save_messages(
            &mut conn,
            &[MessageRow { ephemeral: true, ..message(11) }],
        )
        .unwrap();
        let rows = load_messages(&conn, 7, None, 5).unwrap();
        assert_eq!(rows.len(), 1);
        assert!(rows[0].ephemeral, "ephemeral flag must round-trip");

        // Re-upserting a non-ephemeral copy (fresh from network) clears it,
        // just like `text` or `kind` would be replaced.
        save_messages(
            &mut conn,
            &[MessageRow { ephemeral: false, ..message(11) }],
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
            &[MessageRow { fwd_name: "Ann".into(), fwd_date: 1_700_000_000, ..message(1) }],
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
            &[MessageRow { text: "edited".into(), edited: true, ..message(1) }],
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
        assert_eq!(row.fwd_name, "Ann", "fwd_name survives the deleted-row upsert");
        assert_eq!(row.fwd_date, 1_700_000_000, "fwd_date survives the deleted-row upsert");

        // A real forward header on a later row DOES replace the old one.
        save_messages(
            &mut conn,
            &[MessageRow { fwd_name: "Bob".into(), fwd_date: 1_800_000_000, ..message(1) }],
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
                PollAnswer { text: "Tea".into(), option: "AA==".into(), voters: 3, chosen: false, correct: false },
                PollAnswer { text: "Coffee".into(), option: "AQ==".into(), voters: 9, chosen: true, correct: false },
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
            &[MessageRow { kind: "poll".into(), poll: Some(poll()), ..message(1) }],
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
            &[MessageRow { text: "edited".into(), edited: true, ..message(1) }],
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
        assert_eq!(row.poll, Some(poll()), "poll survives the deleted-row upsert");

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
        assert!(decode_entities("  ").is_empty(), "whitespace is not a value");
        assert!(decode_entities("null").is_empty(), "null is not a Vec");
        assert!(decode_entities("{oops").is_empty(), "malformed JSON falls back to empty");
        assert_eq!(
            decode_entities(r#"[{"kind":"bold","offset":0,"length":2}]"#),
            vec![Entity { kind: "bold".into(), offset: 0, length: 2, target: None }]
        );
    }

    #[test]
    fn revisions_roundtrip_newest_first() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();

        // Nothing archived yet, and an unknown message has no history.
        assert!(load_revisions(&conn, 7, 1).unwrap().is_empty());

        let entities = vec![Entity { kind: "bold".into(), offset: 0, length: 2, target: None }];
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
            .query_row("SELECT min(id) FROM messages WHERE peer_id = 7 AND deleted = 0", [], |row| row.get(0))
            .unwrap();
        assert_eq!(oldest_live, 9);
        for id in [1, 2, 3] {
            assert!(get_message(&conn, 7, id).unwrap().deleted, "row {id} survives");
        }

        // Under the cap nothing goes, and a second trim is a no-op.
        trim_live_messages(&conn, 7, 5000).unwrap();
        assert_eq!(count(&conn, 0), 5000);
        trim_live_messages(&conn, 7, 6000).unwrap();
        assert_eq!(count(&conn, 0), 5000);
        // Another chat's rows are untouched by this chat's trim.
        save_messages(&mut conn, &[MessageRow { peer_id: 8, ..message(1) }]).unwrap();
        trim_live_messages(&conn, 7, 5000).unwrap();
        assert_eq!(count(&conn, 0), 5000);
        assert_eq!(count(&conn, 1), 3);
        assert!(get_message(&conn, 8, 1).is_some());
    }

    #[test]
    fn sync_history_page_applies_the_budget() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let in_chat = |id: i32| MessageRow { peer_id: 8, ..message(id) };
        save_messages(&mut conn, &(1..=5005).map(in_chat).collect::<Vec<_>>()).unwrap();

        // A short page at the very start of the chat: the sync itself keeps
        // every row, but the budget at its end trims down to the cap.
        sync_history_page(&mut conn, false, 8, Some(2), 5, &[in_chat(1)]).unwrap();
        let live: i64 = conn
            .query_row("SELECT count(*) FROM messages WHERE peer_id = 8 AND deleted = 0", [], |row| row.get(0))
            .unwrap();
        assert_eq!(live, 5000);
    }

    #[test]
    fn history_trim_never_evicts_the_requested_span() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(&mut conn, &(1..=5005).map(message).collect::<Vec<_>>()).unwrap();
        conn.execute("UPDATE messages SET media_path = '/kept.jpg' WHERE peer_id = 7 AND id = 1", [])
            .unwrap();

        let page = sync_history_page(&mut conn, false, 7, Some(4), 3, &[message(3), message(2)]).unwrap();

        assert_eq!(ids(&page), [3, 2, 1], "the fetched rows and preserved chip stay returnable");
        assert!(page[2].deleted, "the spared chip is no longer live");
        assert!(page[2].deleted_at.is_some());
        let live: i64 = conn
            .query_row("SELECT count(*) FROM messages WHERE peer_id = 7 AND deleted = 0", [], |row| row.get(0))
            .unwrap();
        assert_eq!(live, LIVE_MESSAGE_CAP as i64, "the exemption does not inflate the budget");
    }

    #[test]
    fn history_trim_preserves_a_full_middle_page() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(&mut conn, &(1..=5005).map(message).collect::<Vec<_>>()).unwrap();

        let page = sync_history_page(&mut conn, false, 7, Some(6), 2, &[message(5), message(4)]).unwrap();

        assert_eq!(ids(&page), [5, 4], "the requested middle span is read inside the history transaction");
        let live: i64 = conn
            .query_row("SELECT count(*) FROM messages WHERE peer_id = 7 AND deleted = 0", [], |row| row.get(0))
            .unwrap();
        assert_eq!(live, LIVE_MESSAGE_CAP as i64);
    }

    #[test]
    fn history_upsert_captures_real_edits_but_not_noise() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let entities = vec![Entity { kind: "bold".into(), offset: 0, length: 2, target: None }];
        save_messages(
            &mut conn,
            &[MessageRow { text: "v1".into(), entities: entities.clone(), ..message(1) }],
        )
        .unwrap();
        let incoming = MessageRow { text: "v2".into(), edited: true, ..message(1) };

        sync_history_page(&mut conn, false, 7, None, 1, std::slice::from_ref(&incoming)).unwrap();
        sync_history_page(&mut conn, false, 7, None, 1, &[incoming]).unwrap();

        let revisions = load_revisions(&conn, 7, 1).unwrap();
        assert_eq!(revisions.len(), 1, "only the v1 -> v2 transition is archived");
        assert_eq!(revisions[0].text, "v1");
        assert_eq!(revisions[0].entities, entities);
    }

    #[test]
    fn history_failure_rolls_back_reconcile_revision_and_upsert() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(&mut conn, &[message(1), MessageRow { text: "v1".into(), ..message(2) }]).unwrap();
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
            &[MessageRow { text: "v2".into(), edited: true, ..message(2) }],
        );
        assert!(result.is_err(), "the injected upsert failure must escape");
        assert!(result.map(|_| ()).is_err());
        assert_eq!(ids(&load_messages(&conn, 7, None, 10).unwrap()), [2, 1]);
        assert_eq!(get_message(&conn, 7, 2).unwrap().text, "v1");
        assert!(load_revisions(&conn, 7, 2).unwrap().is_empty(), "the archived row rolls back too");
    }

    #[test]
    fn dialog_read_outbox_reads_the_cached_value() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        assert_eq!(dialog_read_outbox(&conn, 1).unwrap(), None, "no cached dialog, no value");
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
        assert_eq!(dialog_read_outbox(&conn, 2).unwrap(), None, "another peer is unaffected");
    }

    #[test]
    fn own_edit_archives_the_previous_version_and_writes_the_row() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let old_entities = vec![Entity { kind: "bold".into(), offset: 0, length: 2, target: None }];
        let new_entities = vec![Entity { kind: "italic".into(), offset: 0, length: 2, target: None }];
        save_messages(
            &mut conn,
            &[MessageRow { text: "v1".into(), entities: old_entities.clone(), ..message(1) }],
        )
        .unwrap();

        apply_own_edit(&conn, 7, 1, "v2", &new_entities).unwrap();

        let revisions = load_revisions(&conn, 7, 1).unwrap();
        assert_eq!(revisions.len(), 1, "the accepted edit archives exactly one version");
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
        assert!(row.edited, "a text edit always carries edit_date on the server");
    }

    #[test]
    fn own_edit_twice_archives_once() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(&mut conn, &[MessageRow { text: "v1".into(), ..message(1) }]).unwrap();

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
        save_messages(&mut conn, &[MessageRow { text: "v1".into(), ..message(1) }]).unwrap();
        // The live path first: history sync archives v1 and upserts v2.
        sync_history_page(
            &mut conn,
            false,
            7,
            None,
            1,
            &[MessageRow { text: "v2".into(), edited: true, ..message(1) }],
        )
        .unwrap();

        apply_own_edit(&conn, 7, 1, "v2", &[]).unwrap();

        let revisions = load_revisions(&conn, 7, 1).unwrap();
        assert_eq!(revisions.len(), 1, "the noisy duplicate must not archive v2");
        assert_eq!(revisions[0].text, "v1");
    }

    #[test]
    fn own_edit_then_the_echo_update_archives_once() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(&mut conn, &[MessageRow { text: "v1".into(), ..message(1) }]).unwrap();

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
            &[MessageRow { text: "v2".into(), edited: true, ..message(1) }],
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
        save_messages(&mut conn, &[MessageRow { text: "same".into(), ..message(1) }]).unwrap();
        let entities = vec![Entity { kind: "bold".into(), offset: 0, length: 4, target: None }];

        apply_own_edit(&conn, 7, 1, "same", &entities).unwrap();

        assert_eq!(load_revisions(&conn, 7, 1).unwrap().len(), 1);
        assert_eq!(get_message(&conn, 7, 1).unwrap().entities, entities);
    }

    #[test]
    fn own_edit_failure_rolls_back_the_revision() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_messages(&mut conn, &[MessageRow { text: "v1".into(), ..message(1) }]).unwrap();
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
            &[DialogRow { last_text: "v1".into(), last_id: 1, ..dialog(7, "c") }],
            false,
        )
        .unwrap();
        save_messages(&mut conn, &[MessageRow { text: "v1".into(), ..message(1) }]).unwrap();

        apply_own_edit(&conn, 7, 1, "v2", &[]).unwrap();

        let row = &load_dialogs(&conn).unwrap()[0];
        assert_eq!(row.last_text, "v2", "the preview follows the last message right away");
        assert!(row.last_outgoing, "an own edit is always outgoing");
    }

    #[test]
    fn own_edit_of_an_older_message_leaves_the_preview_alone() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(
            &mut conn,
            0,
            &[DialogRow { last_text: "later".into(), last_id: 5, ..dialog(7, "c") }],
            false,
        )
        .unwrap();
        save_messages(&mut conn, &[MessageRow { text: "v1".into(), ..message(1) }]).unwrap();

        apply_own_edit(&conn, 7, 1, "v2", &[]).unwrap();

        let row = &load_dialogs(&conn).unwrap()[0];
        assert_eq!(row.last_text, "later", "an older edit cannot displace a newer preview");
    }

    #[test]
    fn forget_chat_purges_every_per_peer_table() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(1, "a"), dialog(2, "b")], false).unwrap();
        save_messages(
            &mut conn,
            &[
                MessageRow { peer_id: 1, ..message(1) },
                MessageRow { peer_id: 2, ..message(1) },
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
            note_last_seen(&conn, peer, "offline", 100).unwrap();
            save_revision(&conn, peer, 1, "old", "[]", 100, 200).unwrap();
        }

        forget_chat(&mut conn, 1).unwrap();

        for table in [
            "messages",
            "dialogs",
            "edited_message",
            "read_receipts",
            "last_seen",
            "ghost_exceptions",
            "ghost_typing_exceptions",
            "ghost_read_peers",
            "local_pins",
            "local_message_pins",
        ] {
            let gone: i64 = conn
                .query_row(&format!("SELECT count(*) FROM {table} WHERE peer_id = 1"), [], |row| row.get(0))
                .unwrap();
            let other: i64 = conn
                .query_row(&format!("SELECT count(*) FROM {table} WHERE peer_id = 2"), [], |row| row.get(0))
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
        conn.execute("UPDATE messages SET media_path = '/kept.jpg', deleted_at = 123 WHERE id = 1", [])
            .unwrap();

        delete_messages(&mut conn, false, Some(7), &[1, 2]).unwrap();

        let kept = get_message(&conn, 7, 1).unwrap();
        assert!(kept.deleted);
        assert_eq!(kept.deleted_at, Some(123), "the first deletion timestamp wins");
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
        assert!(receipts.windows(2).all(|pair| pair[0].max_id > pair[1].max_id));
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
        trim_live_messages_except(&conn, 7, cap, &[message(2)]).unwrap();
        assert_eq!(live_ids(&conn), [2, 3], "live < cap: nothing trimmed");
        assert!(get_message(&conn, 7, 1).unwrap().deleted, "anti-delete row survives");

        // Exactly at the cap: still a no-op (count == cap takes the fast path).
        save_messages(&mut conn, &(4..=6).map(message).collect::<Vec<_>>()).unwrap();
        trim_live_messages(&conn, 7, cap).unwrap();
        assert_eq!(live_ids(&conn), [2, 3, 4, 5, 6], "live == cap: nothing trimmed");
        // The _except entry point takes the same at-cap fast path: with live
        // rows exactly at the cap the plain trim deletes nothing, so this one
        // must not either (with or without an exempt span).
        trim_live_messages_except(&conn, 7, cap, &[message(5)]).unwrap();
        assert_eq!(live_ids(&conn), [2, 3, 4, 5, 6], "live == cap: _except trims nothing");

        // Above the cap: exactly the oldest live rows beyond the cap go.
        save_messages(&mut conn, &[message(7), message(8)]).unwrap();
        trim_live_messages(&conn, 7, cap).unwrap();
        assert_eq!(live_ids(&conn), [4, 5, 6, 7, 8], "only the 2 oldest live rows are dropped");
        assert!(get_message(&conn, 7, 1).unwrap().deleted, "anti-delete row still survives");
        assert!(get_message(&conn, 7, 2).is_none(), "trimmed live row is gone");
        assert!(get_message(&conn, 7, 3).is_none(), "trimmed live row is gone");

        // The exempt span is never evicted even when it holds the OLDEST
        // live ids: the budget shrinks by the exempt count and the other
        // rows absorb the trim instead.
        save_messages(&mut conn, &[message(9), message(10), message(11)]).unwrap();
        trim_live_messages_except(&conn, 7, cap, &[message(4), message(5)]).unwrap();
        assert_eq!(live_ids(&conn), [4, 5, 9, 10, 11], "exempt oldest span and newest others stay");
        assert!(get_message(&conn, 7, 6).is_none(), "non-exempt oldest rows are trimmed");
        assert!(get_message(&conn, 7, 1).unwrap().deleted, "anti-delete row untouched throughout");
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
        trim_live_messages_except(&conn, 7, usize::MAX, &[message(2)]).unwrap();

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
            .query_row("SELECT count(*) FROM local_pins WHERE peer_id = 99", [], |row| row.get(0))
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

        assert!(dialog_is_removed(&conn, 7), "an unknown storage state must not trigger network reconcile");
        assert_eq!(muted_and_title(&conn, 7), (Some(true), None), "a read error must not ring");
    }

    #[test]
    fn moving_a_dialog_to_an_occupied_position_keeps_both_peers() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(1, "a"), dialog(2, "b"), dialog(3, "c")], false).unwrap();

        save_dialogs(&mut conn, 2, &[dialog(1, "a moved")], false).unwrap();

        let one: i64 = conn.query_row("SELECT position FROM dialogs WHERE peer_id = 1", [], |row| row.get(0)).unwrap();
        assert_eq!(one, 2);
        assert!(load_dialogs(&conn).unwrap().iter().any(|row| row.id == 3), "the position owner must survive");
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
        conn.execute_batch("DROP TABLE dialogs; DROP TABLE last_seen; DROP TABLE messages").unwrap();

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
            .query_row("SELECT removed FROM dialogs WHERE peer_id = 1", [], |row| row.get(0))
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
            assert!(!plan.to_uppercase().contains("TEMP B-TREE"), "{table} sorts in memory: {plan}");
        }
    }

    #[test]
    fn unfinished_generation_does_not_delete_or_mark_old_dialogs() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(1, "a"), dialog(2, "b"), dialog(3, "c")], false).unwrap();

        save_dialogs_generation_page(&mut conn, 0, &[dialog(1, "a")], true, false).unwrap();

        let rows = load_dialogs(&conn).unwrap();
        assert_eq!(rows.len(), 3, "page 1 must not remove or tombstone the old list");
        let removed: i64 = conn
            .query_row("SELECT count(*) FROM dialogs WHERE removed = 1", [], |row| row.get(0))
            .unwrap();
        assert_eq!(removed, 0);
    }

    #[test]
    fn done_reconcile_purges_only_missing_and_compacts_positions() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(1, "a"), dialog(2, "b"), dialog(3, "c")], false).unwrap();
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
            .query_row("SELECT count(*) FROM local_pins WHERE peer_id > 1", [], |row| row.get(0))
            .unwrap();
        assert_eq!(stale_pins, 0, "removed chats lose their pins and ghost markers");
        let stale_ghost: i64 = conn
            .query_row("SELECT count(*) FROM ghost_read_peers WHERE peer_id > 1", [], |row| row.get(0))
            .unwrap();
        assert_eq!(stale_ghost, 0);
    }

    #[test]
    fn reconcile_with_interleaved_removed_rows_does_not_collide() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(1, "a"), dialog(2, "b"), dialog(3, "c")], false).unwrap();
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
        conn.execute_batch("DROP TRIGGER temp.forbid_position_update").unwrap();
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
                MessageRow { peer_id: 1, ..message(10) },
                MessageRow { peer_id: 2, ..message(11) },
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
            .query_row("SELECT count(*) FROM ghost_read_peers", [], |row| row.get(0))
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
                recent: vec![ReactionPeer { peer_id: 42, date: 1_700_000_123 }],
            }],
            ..message(10)
        };
        save_messages(&mut conn, &[row.clone()]).unwrap();
        let loaded = get_message(&conn, 7, 10).unwrap();
        assert!(loaded.comments);
        assert_eq!(loaded.replies_count, 17);
        assert!(loaded.invert_media);
        assert_eq!(loaded.reactions[0].recent, vec![ReactionPeer { peer_id: 42, date: 1_700_000_123 }]);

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
                content: vec![RichInline::Text { text: "Заголовок".into(), entities: vec![] }],
            }],
        });
        save_messages(&mut conn, &[row.clone()]).unwrap();
        assert_eq!(load_messages(&conn, row.peer_id, None, 2).unwrap()[0].rich_content, row.rich_content);

        row.edited = true;
        row.rich_content = None;
        save_messages(&mut conn, &[row.clone()]).unwrap();
        assert!(get_message_checked(&conn, row.peer_id, row.id).unwrap().unwrap().rich_content.is_none());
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
                MessageRow { peer_id: 8, ..message(1) },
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
                MessageRow { deleted: true, ..message(2) },
                MessageRow { ephemeral: true, ..message(3) },
                MessageRow { kind: "service".into(), ..message(4) },
                MessageRow { peer_id: 9, ..message(5) },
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
                MessageRow { peer_id: 8, ..message(10) },
                MessageRow { peer_id: channel, ..message(1) },
                MessageRow { peer_id: channel, ..message(2) },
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
                MessageRow { peer_id, ..message(15) },
                MessageRow { peer_id, ..message(16) },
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
                MessageRow { peer_id, ..message(14) },
                MessageRow { peer_id, ..message(17) },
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
            },
        )
        .unwrap();

        // Initial sync sees an empty channel: marks initial_synced = 1 with 0 unread.
        let d0 = update_local_channel_sync_in_tx(
            &conn,
            peer_id,
            None,
            None,
            &[],
            "",
            0,
            true,
        )
        .unwrap();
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
            },
        )
        .unwrap();
        save_messages_inner(
            &conn,
            &[
                MessageRow { peer_id, id: 9, date: 90, text: "already deleted".into(), deleted: true, deleted_at: Some(95), ..message(9) },
                MessageRow { peer_id, id: 10, date: 100, text: "p10".into(), ..message(10) },
                MessageRow { peer_id, id: 11, date: 200, text: "p11".into(), ..message(11) },
                MessageRow { peer_id, id: 12, date: 300, text: "p12".into(), ..message(12) },
            ],
        )
        .unwrap();

        // save_deleted = true: missing post 12 is marked deleted = 1 and preview falls back to p11.
        let present1: std::collections::HashSet<i32> = [10, 11].into_iter().collect();
        let changed1 = reconcile_local_channel_deleted_in_tx(&conn, peer_id, 10, &present1, true, 999).unwrap();
        assert_eq!(changed1, 1);
        let rows1 = load_messages(&conn, peer_id, None, 20).unwrap();
        let m12 = rows1.iter().find(|m| m.id == 12).unwrap();
        assert!(m12.deleted);
        assert_eq!(m12.deleted_at, Some(999));
        let ch1 = list_local_channels(&conn).unwrap().pop().unwrap();
        assert_eq!(ch1.last_text, "p11");

        // save_deleted = false: missing live post 11 is hard-deleted, but existing deleted=1 rows (9 and 12) remain intact.
        let present2: std::collections::HashSet<i32> = [10].into_iter().collect();
        let changed2 = reconcile_local_channel_deleted_in_tx(&conn, peer_id, 1, &present2, false, 1000).unwrap();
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
            },
        )
        .unwrap();
        save_messages(
            &mut conn,
            &[
                MessageRow { peer_id: joined_archived, id: 10, date: 100, text: "archived post".into(), ..message(10) },
                MessageRow { peer_id: pure_local, id: 10, date: 200, text: "local post".into(), ..message(10) },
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
        assert!(!p2.text.ends_with('…'), "exact 220-char text is not truncated");
        assert!(p2.outgoing);

        let p3 = previews.iter().find(|p| p.id == 3).unwrap();
        assert_eq!(p3.text.chars().count(), 220);
        assert!(p3.text.ends_with('…'), "overlong multi-byte text ends with ellipsis");
        assert_eq!(p3.text.chars().filter(|&c| c == '😀').count(), 219);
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
                MessageRow { peer_id: -10010, id: 1, date: 100, text: "p1".into(), ..message(1) },
                MessageRow { peer_id: -10010, id: 5, date: 200, text: "active tie higher peer".into(), ..message(5) },
                MessageRow { peer_id: -10020, id: 5, date: 200, text: "local tie lower peer".into(), ..message(5) },
                MessageRow { peer_id: -10010, id: 3, date: 200, text: "active same sec low".into(), ..message(3) },
                MessageRow { peer_id: -10010, id: 4, date: 250, text: "deleted post".into(), deleted: true, ..message(4) },
                MessageRow { peer_id: -10011, id: 2, date: 300, text: "archived".into(), ..message(2) },
                MessageRow { peer_id: 77, id: 9, date: 400, text: "dm".into(), ..message(9) },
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

        let only_local = load_channel_feed(&conn, 10, None, None, None, Some(-10020), false).unwrap();
        assert_eq!(only_local.len(), 1);
        assert_eq!(only_local[0].peer_title, "Local Feed");

        let with_archived = load_channel_feed(&conn, 20, None, None, None, None, true).unwrap();
        assert!(with_archived.iter().any(|p| p.peer_id == -10011));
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
                MessageRow { peer_id: -10010, id: 10, sender_id: Some(111), sender_name: "Bob".into(), date: 500, ..message(10) },
                MessageRow { peer_id: -10010, id: 11, sender_id: Some(222), sender_name: "Alice".into(), date: 600, ..message(11) },
                MessageRow { peer_id: -10010, id: 12, sender_id: Some(111), sender_name: "Bob".into(), date: 700, ..message(12) },
                MessageRow { peer_id: -10010, id: 13, sender_id: Some(-10010), sender_name: "Channel".into(), date: 800, ..message(13) },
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
                MessageRow { peer_id: -10010, id: 1, date: 100, text: "older".into(), ..message(1) },
                MessageRow { peer_id: -10010, id: 3, date: 200, text: "same-sec-low".into(), ..message(3) },
                MessageRow { peer_id: -10010, id: 5, date: 200, text: "same-sec-high".into(), ..message(5) },
            ],
        )
        .unwrap();

        // Only before_date supplied: strictly older date only (never date=200).
        let by_date = load_channel_feed(&conn, 10, Some(200), None, None, None, false).unwrap();
        assert_eq!(by_date.iter().map(|p| p.message.id).collect::<Vec<_>>(), vec![1]);

        // before_date + before_id without before_peer_id: never re-returns id=5 at date=200.
        let by_date_id = load_channel_feed(&conn, 10, Some(200), Some(5), None, None, false).unwrap();
        assert_eq!(by_date_id.iter().map(|p| p.message.id).collect::<Vec<_>>(), vec![3, 1]);
    }

    #[test]
    fn reconcile_dialog_generation_preserves_local_channel_message_pins() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        save_dialogs(&mut conn, 0, &[dialog(7, "Alice"), dialog(8, "Gone")], false).unwrap();
        conn.execute(
            "INSERT INTO local_channels (peer_id, access_hash, username, title, photo_id, added_at)
             VALUES (-10020, 123, 'localnews', 'Local Feed', NULL, 1000)",
            [],
        )
        .unwrap();
        save_messages(
            &mut conn,
            &[
                MessageRow { peer_id: -10020, id: 42, text: "local pinned".into(), ..message(42) },
                MessageRow { peer_id: 8, id: 9, text: "gone pinned".into(), ..message(9) },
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
        let row = MessageRow { peer_id: 7, id: 1, text: "hello".into(), ..message(1) };
        save_messages(&mut conn, std::slice::from_ref(&row)).unwrap();

        let before = conn.total_changes();
        save_messages(&mut conn, std::slice::from_ref(&row)).unwrap();
        assert_eq!(conn.total_changes(), before, "unchanged re-upsert must skip disk write");

        let edited = MessageRow { text: "edited".into(), edited: true, ..row.clone() };
        save_messages(&mut conn, &[edited]).unwrap();
        assert!(conn.total_changes() > before, "changed row must still write");
        assert_eq!(get_message(&conn, 7, 1).unwrap().text, "edited");
    }

    #[test]
    fn delete_messages_and_clear_chat_purge_translations_cache() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let ch = -10077_i64;
        save_dialogs(&mut conn, 0, &[dialog(7, "Alice"), dialog(ch, "Chan")], false).unwrap();
        save_messages(
            &mut conn,
            &[
                MessageRow { peer_id: 7, id: 10, text: "secret dm".into(), ..message(10) },
                MessageRow { peer_id: 7, id: 11, text: "keep dm".into(), ..message(11) },
                MessageRow { peer_id: ch, id: 20, text: "secret ch".into(), ..message(20) },
            ],
        )
        .unwrap();
        save_translation(&conn, 7, 10, "ru", "google", "секрет", &[], 100).unwrap();
        save_translation(&conn, 7, 11, "ru", "google", "оставить", &[], 100).unwrap();
        save_translation(&conn, ch, 20, "ru", "google", "канал", &[], 100).unwrap();

        delete_messages(&mut conn, false, None, &[10]).unwrap();
        assert!(cached_translation(&conn, 7, 10, "ru", "google").unwrap().is_none());
        assert!(cached_translation(&conn, 7, 11, "ru", "google").unwrap().is_some());

        delete_messages(&mut conn, false, Some(ch), &[20]).unwrap();
        assert!(cached_translation(&conn, ch, 20, "ru", "google").unwrap().is_none());

        clear_or_archive_chat_with_outbox(&mut conn, 7, false).unwrap();
        assert!(cached_translation(&conn, 7, 11, "ru", "google").unwrap().is_none());
    }

    #[test]
    fn malformed_random_ids_preserve_outbox_row() -> rusqlite::Result<()> {
        let mut conn = Connection::open_in_memory()?;
        conn.execute_batch(
            "CREATE TABLE outgoing_queue (id INTEGER PRIMARY KEY, peer_id INTEGER, topic_id INTEGER, random_ids TEXT);
             INSERT INTO outgoing_queue VALUES (1, 42, NULL, '[');",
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
        assert!(seen.at <= unix_now() + 1, "online expiry must be clamped to now");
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
        assert_eq!(get_message_checked(&conn, 7, 10).unwrap().unwrap().text, "own v4");

        let echo_v4 = MessageRow {
            id: 10,
            peer_id: 7,
            text: "own v4 echoed".into(),
            edited: true,
            edit_date: Some(3_100),
            ..message(10)
        };
        save_messages(&mut conn, &[echo_v4]).unwrap();
        assert_eq!(get_message_checked(&conn, 7, 10).unwrap().unwrap().text, "own v4 echoed");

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
        assert_eq!(get_message(&conn, 7, 50).unwrap().text, "second edit same second");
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
                DialogRow { unread: 0, last_id: 1, last_text: "old".into(), ..dialog(1, "Alice") },
                DialogRow { unread: 1, last_id: 10, last_text: "hi".into(), ..dialog(2, "Bob") },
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
        assert_eq!(rows[1].unread, 2, "concurrent live bump survives stale page");

        // #080: deleting the only unread incoming message decrements dialogs.unread
        let msg = MessageRow { peer_id: 2, id: 11, outgoing: false, ..message(11) };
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
        save_dialogs(&mut conn, 0, &[DialogRow { unread: 0, ..dialog(1, "Alice") }], false).unwrap();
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
        reconcile_local_channel_deleted_in_tx(&conn, ch_peer, 10, &present, false, 9999).unwrap();
        let rows = load_messages(&conn, ch_peer, None, 10).unwrap();
        assert_eq!(rows.len(), 1, "plain row deleted, media-backed row preserved");
        assert_eq!(rows[0].id, 11);
        assert!(rows[0].deleted);
        assert_eq!(rows[0].media_path.as_deref(), Some("deleted_media/keep.jpg"));
    }

    #[test]
    fn forget_chat_clears_message_tombstones_and_archive_bumps_live_rev() {
        let db = store::open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        let peer_id = 4201i64;
        save_dialogs(&mut conn, 0, &[DialogRow { last_id: 5, ..dialog(peer_id, "ForgetMe") }], false).unwrap();
        save_messages(&mut conn, &[MessageRow { peer_id, ..message(5) }]).unwrap();
        delete_messages(&mut conn, false, Some(peer_id), &[5]).unwrap();
        assert!(is_tombstoned(&conn, peer_id, 5).unwrap());

        let rev_before: i64 = conn
            .query_row("SELECT live_rev FROM dialogs WHERE peer_id = ?1", [peer_id], |r| r.get(0))
            .unwrap();
        let _ = clear_or_archive_chat_with_outbox(&mut conn, peer_id, true).unwrap();
        let rev_after: i64 = conn
            .query_row("SELECT live_rev FROM dialogs WHERE peer_id = ?1", [peer_id], |r| r.get(0))
            .unwrap();
        assert!(rev_after > rev_before, "archive_chat_ops must bump live_rev");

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
        conn.execute("UPDATE dialogs SET position = 0 WHERE peer_id = ?1", [archived_peer]).unwrap();
        conn.execute("UPDATE dialogs SET position = 5 WHERE peer_id = ?1", [active_peer]).unwrap();

        recompact_unarchived_positions(&conn).expect("compaction must relocate conflicting archived row");
        let active_pos: i64 = conn
            .query_row("SELECT position FROM dialogs WHERE peer_id = ?1", [active_peer], |r| r.get(0))
            .unwrap();
        assert_eq!(active_pos, 0);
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
            .query_row("SELECT unread FROM dialogs WHERE peer_id = ?1", [peer_id], |r| r.get(0))
            .unwrap();
        assert_eq!(unread, 1);
    }
}
