//! Durable per-account queue for chat sends.

use crate::error::UiError;
use crate::forum::GENERAL_TOPIC;
use crate::store::Db;
use crate::store::chats::MessageRow;
use crate::{
    actions, chats,
    commands::ensure_main_window,
    tg::{Handles, Telegram},
    updates::UiEvent,
};
use futures_util::stream::{FuturesUnordered, StreamExt};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{Manager, State, Window};
use tokio::sync::Notify;

#[derive(Clone, Copy)]
pub(crate) struct Replay {
    pub random_id: i64,
    pub generation: u64,
}

pub(crate) fn check_replay(
    tg: &Telegram,
    handles: &Handles,
    replay: Option<Replay>,
) -> Result<(), UiError> {
    if replay.is_some_and(|replay| {
        handles.generation != replay.generation
            || !tg.slot_is_current(&handles.slot, handles.generation)
    }) {
        return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
    }
    Ok(())
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Payload {
    Text {
        body: String,
        silent: bool,
    },
    Rich {
        markdown: String,
    },
    Files {
        caption: String,
        files: Vec<Attachment>,
    },
    Voice {
        size: u64,
    },
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Attachment {
    token: String,
    name: String,
    size: u64,
    as_photo: bool,
    video: String,
}

#[derive(Deserialize)]
pub(crate) struct FileGroup {
    caption: String,
    files: Vec<Attachment>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum Submission {
    Text {
        body: String,
        silent: bool,
    },
    Rich {
        markdown: String,
    },
    Files {
        caption: String,
        files: Vec<Attachment>,
    },
    FileGroups {
        groups: Vec<FileGroup>,
    },
    Voice {
        token: String,
        size: u64,
    },
}

impl Submission {
    fn prepare(self) -> Result<(Payload, Vec<(String, u64)>), UiError> {
        let mut staging = Vec::new();
        let payload = match self {
            Self::Text { body, silent } => {
                chats::prepare_text(&body)?;
                Payload::Text { body, silent }
            }
            Self::Rich { markdown } => {
                crate::rich_message::prepare_markdown(&markdown)?;
                Payload::Rich { markdown }
            }
            Self::Files { caption, files } => {
                if !(1..=10).contains(&files.len()) {
                    return Err(UiError::new(
                        "UPLOAD_FAILED",
                        "expected from one to ten files",
                    ));
                }
                if crate::markup::parse(caption.trim())
                    .0
                    .encode_utf16()
                    .count()
                    > 1024
                {
                    return Err(UiError::new("CAPTION_TOO_LONG", "the caption is too long"));
                }
                for file in &files {
                    if file.size == 0
                        || file.size > 2 * 1024 * 1024 * 1024
                        || staging.iter().any(|(token, _)| token == &file.token)
                    {
                        return Err(UiError::new("UPLOAD_FAILED", "invalid staged file"));
                    }
                    staging.push((file.token.clone(), file.size));
                }
                Payload::Files { caption, files }
            }
            Self::Voice { token, size } => {
                if size == 0 || size > 32 * 1024 * 1024 {
                    return Err(UiError::new("VOICE_EMPTY", "invalid recorded voice note"));
                }
                staging.push((token, size));
                Payload::Voice { size }
            }
            Self::FileGroups { .. } => {
                return Err(UiError::new(
                    "OUTBOX_INVALID",
                    "unexpected nested file groups",
                ));
            }
        };
        Ok((payload, staging))
    }
}

struct NewJob {
    reply_to: Option<i32>,
    ids: Vec<i64>,
    payload: Payload,
}

struct Job {
    id: i64,
    peer_id: i64,
    topic_id: Option<i32>,
    reply_to: Option<i32>,
    random_ids: Vec<i64>,
    payload: Payload,
    attempt: u32,
    error: Option<String>,
}

impl Job {
    fn staged_ids(&self) -> &[i64] {
        match self.payload {
            Payload::Files { .. } | Payload::Voice { .. } => &self.random_ids,
            Payload::Text { .. } | Payload::Rich { .. } => &[],
        }
    }

    /// 0 = lightweight text/rich, 1 = heavy file/voice uploads.
    fn delivery_class(&self) -> u8 {
        match self.payload {
            Payload::Text { .. } | Payload::Rich { .. } => 0,
            Payload::Files { .. } | Payload::Voice { .. } => 1,
        }
    }
}

fn insert(
    conn: &rusqlite::Connection,
    peer_id: i64,
    topic_id: Option<i32>,
    reply_to: Option<i32>,
    random_ids: &[i64],
    payload: &Payload,
    now: i64,
) -> Result<i64, UiError> {
    let random_ids = serde_json::to_string(random_ids).map_err(UiError::internal)?;
    let payload = serde_json::to_string(payload).map_err(UiError::internal)?;
    conn.execute(
        "INSERT INTO outgoing_queue (peer_id, topic_id, reply_to, random_ids, payload, next_try)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![peer_id, topic_id, reply_to, random_ids, payload, now],
    )?;
    Ok(conn.last_insert_rowid())
}

fn enqueue_batch(
    db: &Db,
    peer_id: i64,
    topic_id: Option<i32>,
    jobs: &[NewJob],
    now: i64,
) -> Result<Vec<i64>, UiError> {
    let mut conn = db.lock().map_err(UiError::internal)?;
    let tx = conn.transaction()?;
    let ids = jobs
        .iter()
        .map(|job| {
            insert(
                &tx,
                peer_id,
                topic_id,
                job.reply_to,
                &job.ids,
                &job.payload,
                now,
            )
        })
        .collect::<Result<Vec<_>, _>>()?;
    tx.commit()?;
    Ok(ids)
}

const COLUMNS: &str = "job.id, job.peer_id, job.topic_id, job.reply_to, job.random_ids, job.payload, job.attempt, job.error";

fn from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Job> {
    fn json<T: serde::de::DeserializeOwned>(
        row: &rusqlite::Row<'_>,
        col: usize,
    ) -> rusqlite::Result<T> {
        let value = row.get_ref(col)?.as_str()?;
        serde_json::from_str(value).map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(
                col,
                rusqlite::types::Type::Text,
                Box::new(error),
            )
        })
    }
    Ok(Job {
        id: row.get(0)?,
        peer_id: row.get(1)?,
        topic_id: row.get(2)?,
        reply_to: row.get(3)?,
        random_ids: json(row, 4)?,
        payload: json(row, 5)?,
        attempt: row.get(6)?,
        error: row.get(7)?,
    })
}

fn next_ready_filtered(db: &Db, now: i64, blocked_peers: &[i64]) -> Result<Option<Job>, UiError> {
    crate::chats::with_db(db, |conn| {
        // Loop so that isolating a corrupt lane head immediately unblocks the next
        // valid job in the same peer/topic lane without waiting for another tick.
        for _ in 0..32 {
            let mut corrupt_rows: Vec<(i64, String)> = Vec::new();
            let best = {
                let mut query = conn.prepare_cached(&format!(
                    "SELECT {COLUMNS} FROM outgoing_queue job
                     WHERE job.error IS NULL AND job.next_try <= ?1 AND NOT EXISTS (
                         SELECT 1 FROM peer_purge_holds h WHERE h.peer_id = job.peer_id
                     ) AND NOT EXISTS (
                         SELECT 1 FROM outgoing_queue held WHERE held.peer_id = job.peer_id
                             AND held.error IN (?3, ?4, ?5, ?6)
                     ) AND NOT EXISTS (
                         SELECT 1 FROM outgoing_queue earlier WHERE earlier.id < job.id
                             AND earlier.peer_id = job.peer_id AND COALESCE(earlier.topic_id, ?2) = COALESCE(job.topic_id, ?2)
                             AND earlier.error IS NULL
                     ) ORDER BY job.id"
                ))?;
                let mut rows = query.query(params![
                    now,
                    GENERAL_TOPIC,
                    PEER_PURGE_PRE_RPC,
                    PEER_PURGE_CONFIRMED,
                    PEER_PURGE_PENDING,
                    PEER_PURGE_INTERRUPTED
                ])?;
                // Keep strict FIFO per peer (each peer's oldest eligible lane head),
                // then prioritize lightweight text/rich over unstarted heavy uploads
                // across different peers.
                let mut seen_peers: HashSet<i64> = HashSet::new();
                let mut best: Option<Job> = None;
                while let Some(row) = rows.next()? {
                    let job = match from_row(row) {
                        Ok(job) => job,
                        Err(err) => {
                            if let Ok(bad_id) = row.get::<_, i64>(0) {
                                tracing::warn!(
                                    job_id = bad_id,
                                    "isolating corrupt outbox row so it cannot poison queue: {err}"
                                );
                                let mut reason = format!("CORRUPT_ROW: {err}");
                                if reason.len() > 512 {
                                    let mut end = 512;
                                    while end > 0 && !reason.is_char_boundary(end) {
                                        end -= 1;
                                    }
                                    reason.truncate(end);
                                }
                                corrupt_rows.push((bad_id, reason));
                                continue;
                            }
                            return Err(err);
                        }
                    };
                    if blocked_peers.contains(&job.peer_id) || !seen_peers.insert(job.peer_id) {
                        continue;
                    }
                    let better = match &best {
                        None => true,
                        Some(prev) => {
                            (job.delivery_class(), job.id) < (prev.delivery_class(), prev.id)
                        }
                    };
                    if better {
                        best = Some(job);
                        if best.as_ref().is_some_and(|j| j.delivery_class() == 0) {
                            // Rows arrive ordered by id ASC; the first class-0 peer head
                            // is strictly optimal.
                            break;
                        }
                    }
                }
                best
            };
            if corrupt_rows.is_empty() {
                return Ok(best);
            }
            for (bad_id, reason) in corrupt_rows {
                let _ = conn.execute(
                    "UPDATE outgoing_queue SET error = ?2 WHERE id = ?1 AND error IS NULL",
                    params![bad_id, reason],
                );
            }
            if best.is_some() {
                return Ok(best);
            }
        }
        Ok(None)
    })
}

#[cfg(test)]
fn next_ready(db: &Db, now: i64) -> Result<Option<Job>, UiError> {
    next_ready_filtered(db, now, &[])
}

fn get(db: &Db, id: i64) -> Result<Option<Job>, UiError> {
    crate::chats::with_db(db, |conn| {
        conn.prepare_cached(&format!(
            "SELECT {COLUMNS} FROM outgoing_queue job WHERE job.id = ?1"
        ))?
        .query_row([id], from_row)
        .optional()
    })
}

fn list(db: &Db, peer_id: i64, topic_id: Option<i32>) -> Result<Vec<Job>, UiError> {
    crate::chats::with_db(db, |conn| {
        let mut query = conn.prepare_cached(&format!(
            "SELECT {COLUMNS} FROM outgoing_queue job WHERE job.peer_id = ?1
             AND (?2 IS NULL OR COALESCE(job.topic_id, ?3) = ?2) ORDER BY job.id"
        ))?;
        query
            .query_map(params![peer_id, topic_id, GENERAL_TOPIC], from_row)?
            .collect()
    })
}

fn defer(db: &Db, id: i64, next_try: i64) -> Result<(), UiError> {
    crate::chats::with_db(db, |conn| {
        conn.execute(
            "UPDATE outgoing_queue SET next_try = ?2, attempt = attempt + 1 WHERE id = ?1",
            params![id, next_try],
        )
        .map(|_| ())
    })
}

fn defer_paused(db: &Db, id: i64, next_try: i64) -> Result<(), UiError> {
    crate::chats::with_db(db, |conn| {
        conn.execute(
            "UPDATE outgoing_queue SET next_try = ?2 WHERE id = ?1",
            params![id, next_try],
        )
        .map(|_| ())
    })
}

fn fail(db: &Db, id: i64, code: &str) -> Result<(), UiError> {
    crate::chats::with_db(db, |conn| {
        conn.execute(
            "UPDATE outgoing_queue SET error = ?2 WHERE id = ?1",
            params![id, code],
        )
        .map(|_| ())
    })
}

fn retry(db: &Db, id: i64, now: i64) -> Result<(), UiError> {
    crate::chats::with_db(db, |conn| {
        conn.execute(
            "UPDATE outgoing_queue SET error = NULL, next_try = ?2 WHERE id = ?1",
            params![id, now],
        )
        .map(|_| ())
    })
}

fn cancel_job(db: &Db, id: i64) -> Result<(), UiError> {
    crate::chats::with_db(db, |conn| {
        let tx = conn.transaction()?;
        let row: Option<(i64, Option<String>)> = tx
            .query_row(
                "SELECT peer_id, error FROM outgoing_queue WHERE id = ?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if let Some((peer_id, Some(err))) = row {
            if matches!(
                err.as_str(),
                PEER_PURGE_PRE_RPC
                    | PEER_PURGE_CONFIRMED
                    | PEER_PURGE_PENDING
                    | PEER_PURGE_INTERRUPTED
            ) {
                tx.execute(
                    "UPDATE outgoing_queue SET error = ?2 WHERE peer_id = ?1 AND id != ?3 AND error IS NULL",
                    params![peer_id, err, id],
                )?;
            }
        }
        tx.execute("DELETE FROM outgoing_queue WHERE id = ?1", [id])?;
        tx.commit()?;
        Ok(())
    })
}

fn remove(db: &Db, id: i64) -> Result<(), UiError> {
    crate::chats::with_db(db, |conn| {
        conn.execute("DELETE FROM outgoing_queue WHERE id = ?1", [id])
            .map(|_| ())
    })
}

pub(crate) const PEER_PURGE_PRE_RPC: &str = "PEER_PURGE_PRE_RPC";
pub(crate) const PEER_PURGE_CONFIRMED: &str = "PEER_PURGE_CONFIRMED";
pub(crate) const PEER_PURGE_PENDING: &str = "PEER_PURGE_PENDING";
pub(crate) const PEER_PURGE_INTERRUPTED: &str = "PEER_PURGE_INTERRUPTED";

pub(crate) fn mark_peer_purge_pending(db: &Db, peer_id: i64) -> Result<(), UiError> {
    crate::chats::with_db(db, |conn| {
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO peer_purge_holds (peer_id, state) VALUES (?1, ?2) ON CONFLICT(peer_id) DO NOTHING",
            params![peer_id, PEER_PURGE_PRE_RPC],
        )?;
        tx.execute(
            "UPDATE outgoing_queue SET error = ?2 WHERE peer_id = ?1 AND error IS NULL",
            params![peer_id, PEER_PURGE_PRE_RPC],
        )?;
        tx.commit()?;
        Ok(())
    })
}

pub(crate) fn confirm_peer_purge(db: &Db, peer_id: i64) -> Result<(), UiError> {
    crate::chats::with_db(db, |conn| {
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO peer_purge_holds (peer_id, state) VALUES (?1, ?2)
             ON CONFLICT(peer_id) DO UPDATE SET state = excluded.state",
            params![peer_id, PEER_PURGE_CONFIRMED],
        )?;
        tx.execute(
            "UPDATE outgoing_queue SET error = ?2 WHERE peer_id = ?1 AND error IN (?3, ?4, ?5)",
            params![
                peer_id,
                PEER_PURGE_CONFIRMED,
                PEER_PURGE_PRE_RPC,
                PEER_PURGE_INTERRUPTED,
                PEER_PURGE_PENDING
            ],
        )?;
        tx.commit()?;
        Ok(())
    })
}

pub(crate) fn clear_peer_purge_pending(db: &Db, peer_id: i64) -> Result<(), UiError> {
    crate::chats::with_db(db, |conn| {
        let tx = conn.transaction()?;
        tx.execute(
            "DELETE FROM peer_purge_holds WHERE peer_id = ?1 AND state = ?2",
            params![peer_id, PEER_PURGE_PRE_RPC],
        )?;
        tx.execute(
            "UPDATE outgoing_queue SET error = NULL WHERE peer_id = ?1 AND error = ?2",
            params![peer_id, PEER_PURGE_PRE_RPC],
        )?;
        tx.commit()?;
        Ok(())
    })
}

pub(crate) fn reconcile_peer_purge_pending(
    db: &Db,
    queue: &Queue,
    slot: &str,
    generation: u64,
) -> Result<(), UiError> {
    // A live purge inserts into `suppressed` before writing PRE_RPC. Holding
    // `suppressed` across the reset guarantees no new PRE_RPC can appear
    // mid-reconcile, while sticky is read first (matching Drop lock order).
    let mut live: HashSet<i64> = queue
        .sticky_suppressed
        .lock()
        .map(|set| {
            set.iter()
                .filter(|(s, g, _)| s == slot && *g == generation)
                .map(|(_, _, p)| *p)
                .collect()
        })
        .unwrap_or_default();
    let suppressed = queue.suppressed.lock().map_err(UiError::internal)?;
    live.extend(
        suppressed
            .keys()
            .filter(|(s, g, _)| s == slot && *g == generation)
            .map(|(_, _, p)| *p),
    );
    crate::chats::with_db(db, |conn| {
        let tx = conn.transaction()?;
        // Backfill peer-level holds from any legacy pre-v42 outgoing_queue purge markers.
        tx.execute(
            "INSERT INTO peer_purge_holds (peer_id, state)
             SELECT DISTINCT peer_id, error FROM outgoing_queue
             WHERE error IN (?1, ?2, ?3, ?4)
             ON CONFLICT(peer_id) DO NOTHING",
            params![
                PEER_PURGE_CONFIRMED,
                PEER_PURGE_PENDING,
                PEER_PURGE_INTERRUPTED,
                PEER_PURGE_PRE_RPC
            ],
        )?;
        let peers: Vec<i64> = {
            let mut stmt = tx.prepare_cached(
                "SELECT peer_id FROM peer_purge_holds WHERE state = ?1
                 UNION
                 SELECT DISTINCT peer_id FROM outgoing_queue WHERE error = ?1",
            )?;
            let rows = stmt.query_map([PEER_PURGE_PRE_RPC], |r| r.get(0))?;
            rows.collect::<Result<_, _>>()?
        };
        for peer_id in peers {
            if !live.contains(&peer_id) {
                // Fail closed: the app may have crashed after Telegram processed
                // delete_dialog but before confirm_peer_purge hit SQLite. Never
                // auto-send queued messages into a potentially deleted chat.
                tx.execute(
                    "UPDATE peer_purge_holds SET state = ?3 WHERE peer_id = ?1 AND state = ?2",
                    params![peer_id, PEER_PURGE_PRE_RPC, PEER_PURGE_INTERRUPTED],
                )?;
                tx.execute(
                    "UPDATE outgoing_queue SET error = ?3 WHERE peer_id = ?1 AND error = ?2",
                    params![peer_id, PEER_PURGE_PRE_RPC, PEER_PURGE_INTERRUPTED],
                )?;
            }
        }
        tx.execute(
            "UPDATE peer_purge_holds SET state = ?2 WHERE state = ?1",
            params![PEER_PURGE_PENDING, PEER_PURGE_CONFIRMED],
        )?;
        tx.execute(
            "UPDATE outgoing_queue SET error = ?2 WHERE error = ?1",
            params![PEER_PURGE_PENDING, PEER_PURGE_CONFIRMED],
        )?;
        tx.commit()?;
        Ok(())
    })
}

fn remove_for_peer(db: &Db, peer_id: i64) -> Result<(), UiError> {
    crate::chats::with_db(db, |conn| {
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM outgoing_queue WHERE peer_id = ?1", [peer_id])?;
        tx.execute("DELETE FROM peer_purge_holds WHERE peer_id = ?1", [peer_id])?;
        tx.commit()?;
        Ok(())
    })
}

pub(crate) fn finalize_purged_peer(
    tg: &Telegram,
    handles: &Handles,
    peer_id: i64,
    purged: &[(Option<i32>, Vec<i64>)],
) {
    let folder = tg.outbox_folder(handles);
    let mut topics: std::collections::BTreeSet<Option<i32>> = std::collections::BTreeSet::new();
    topics.insert(None);
    for (topic_id, ids) in purged {
        topics.insert(*topic_id);
        discard_files(&folder, ids);
    }
    let events: Vec<_> = topics
        .into_iter()
        .map(|topic_id| UiEvent::OutgoingQueue {
            peer_id,
            topic_id,
            messages: Vec::new(),
        })
        .collect();
    handles.ui.send(events);
}

#[allow(dead_code)]
pub(crate) fn purge_peer(
    tg: &Telegram,
    queue: &Queue,
    handles: &Handles,
    peer_id: i64,
) -> Result<usize, UiError> {
    let key = (handles.slot.clone(), handles.generation, peer_id);
    let jobs = {
        let mut epochs = queue.peer_epoch.lock().map_err(UiError::internal)?;
        let entry = epochs.entry(key).or_insert(0);
        *entry = entry.saturating_add(1);
        let jobs = list(&handles.db, peer_id, None)?;
        remove_for_peer(&handles.db, peer_id)?;
        jobs
    };
    let purged: Vec<(Option<i32>, Vec<i64>)> = jobs
        .iter()
        .map(|j| (j.topic_id, j.staged_ids().to_vec()))
        .collect();
    let count = purged.len();
    finalize_purged_peer(tg, handles, peer_id, &purged);
    Ok(count)
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

fn outbox_file(folder: &Path, random_id: i64) -> PathBuf {
    folder.join(format!("{:016x}.data", random_id as u64))
}

const ORPHAN_GRACE: Duration = Duration::from_secs(60);

fn parse_outbox_data_filename(name: &str) -> Option<u64> {
    let hex_part = name.strip_suffix(".data")?;
    if hex_part.len() != 16 || !hex_part.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    u64::from_str_radix(hex_part, 16).ok()
}

/// Removes unreferenced `<16hex>.data` files left behind after a crash between
/// `copy_staged_files` and `enqueue_batch` (or after DB removal before unlink) (#040).
/// Must be called only while holding the account's staging write lock.
fn reconcile_orphan_outbox_files(
    db: &Db,
    folder: &Path,
    now: SystemTime,
) -> Result<usize, UiError> {
    if !folder.is_dir() {
        return Ok(0);
    }
    // Collect EVERY referenced random_id across all queued jobs (including failed ones).
    // Fail closed if any row cannot be parsed so we never delete live attachments.
    let referenced: HashSet<u64> = crate::chats::with_db(db, |conn| {
        let mut stmt = conn.prepare_cached("SELECT random_ids FROM outgoing_queue")?;
        let mut rows = stmt.query([])?;
        let mut ids = HashSet::new();
        while let Some(row) = rows.next()? {
            let raw: String = row.get(0)?;
            let parsed: Vec<i64> = serde_json::from_str(&raw).map_err(|err| {
                rusqlite::Error::FromSqlConversionFailure(
                    0,
                    rusqlite::types::Type::Text,
                    Box::new(err),
                )
            })?;
            for id in parsed {
                ids.insert(id as u64);
            }
        }
        Ok(ids)
    })?;

    let entries = match std::fs::read_dir(folder) {
        Ok(rd) => rd,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(err) => return Err(err.into()),
    };

    let mut removed = 0usize;
    for entry in entries {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let path = entry.path();
        let meta = match std::fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if !meta.file_type().is_file() {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let Some(file_id) = parse_outbox_data_filename(&name) else {
            continue;
        };
        if referenced.contains(&file_id) {
            continue;
        }
        let Ok(modified) = meta.modified() else {
            continue;
        };
        let Ok(age) = now.duration_since(modified) else {
            // Future mtime: skip conservatively.
            continue;
        };
        if age < ORPHAN_GRACE {
            continue;
        }
        match std::fs::remove_file(&path) {
            Ok(()) => removed += 1,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                tracing::warn!(path = %path.display(), "orphan outbox cleanup failed: {err}");
            }
        }
    }
    Ok(removed)
}

fn copy_staged_files(
    folder: &Path,
    slot: &str,
    ids: &[i64],
    staged: &[(String, u64)],
) -> Result<(), UiError> {
    use std::fs::{self, File, OpenOptions};
    if staged.is_empty() {
        return Ok(());
    }
    match fs::create_dir(folder) {
        Ok(()) => (),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists && folder.is_dir() => (),
        Err(error) => return Err(error.into()),
    }
    let mut owned = Vec::with_capacity(ids.len());
    let mut copy = || -> Result<(), UiError> {
        for (&id, (token, expected_size)) in ids.iter().zip(staged) {
            let mut source = File::open(actions::staging_path(slot, token)?)?;
            if source.metadata()?.len() != *expected_size {
                return Err(UiError::new(
                    "UPLOAD_FAILED",
                    "a staged file has an unexpected length",
                ));
            }
            let path = outbox_file(folder, id);
            let mut output = OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&path)?;
            owned.push(path);
            if std::io::copy(&mut source, &mut output)? != *expected_size {
                return Err(UiError::new(
                    "UPLOAD_FAILED",
                    "a staged file changed during copying",
                ));
            }
            output.sync_all()?;
        }
        Ok(())
    };
    let result = copy();
    if result.is_err() {
        for path in owned {
            let _ = fs::remove_file(path);
        }
    }
    result
}

fn discard_files(folder: &Path, ids: &[i64]) {
    for &id in ids {
        let _ = std::fs::remove_file(outbox_file(folder, id));
    }
}

async fn deliver(
    tg: &Telegram,
    queue: &Queue,
    handles: &Handles,
    folder: &Path,
    job: &Job,
) -> Result<Vec<MessageRow>, UiError> {
    if queue.is_suppressed(&handles.slot, handles.generation, job.peer_id) {
        return Err(UiError::new("OUTBOX_PAUSED", "peer operation in progress"));
    }
    if get(&handles.db, job.id)?.is_none() {
        return Err(UiError::new("OUTBOX_ABORTED", "outgoing job was cancelled"));
    }
    let invalid = || UiError::new("OUTBOX_INVALID", "the queued message is invalid");
    let replay = Replay {
        random_id: *job.random_ids.first().ok_or_else(invalid)?,
        generation: handles.generation,
    };
    check_replay(tg, handles, Some(replay))?;
    match &job.payload {
        Payload::Text { body, silent } => {
            let (text, entities) = chats::prepare_text(body)?;
            Ok(vec![
                chats::send_prepared_text(
                    tg,
                    Some(&handles.slot),
                    job.peer_id,
                    text,
                    entities,
                    job.reply_to,
                    *silent,
                    None,
                    job.topic_id,
                    None,
                    Some(replay),
                )
                .await?,
            ])
        }
        Payload::Rich { markdown } => {
            let (fallback, rich) = crate::rich_message::prepare_markdown(markdown)?;
            Ok(vec![
                chats::send_prepared_text(
                    tg,
                    Some(&handles.slot),
                    job.peer_id,
                    fallback,
                    Vec::new(),
                    job.reply_to,
                    false,
                    None,
                    job.topic_id,
                    Some(rich),
                    Some(replay),
                )
                .await?,
            ])
        }
        Payload::Files { caption, files } => {
            if job.random_ids.len() != files.len() {
                return Err(invalid());
            }
            if let [file] = files.as_slice() {
                let path = outbox_file(folder, replay.random_id);
                let file_data = actions::OutgoingFile {
                    peer_id: job.peer_id,
                    name: file.name.clone(),
                    caption: caption.clone(),
                    reply_to: job.reply_to,
                    topic_id: job.topic_id,
                    as_photo: file.as_photo,
                    token: file.token.clone(),
                    video: actions::parse_video(&file.video),
                    silent: false,
                    schedule_date: None,
                };
                return Ok(vec![
                    actions::resend_staged_file(
                        tg,
                        &handles.slot,
                        file_data,
                        &path,
                        file.size,
                        replay,
                    )
                    .await?,
                ]);
            }
            let files = files
                .iter()
                .zip(&job.random_ids)
                .map(|(file, &random_id)| actions::StagedAlbumFile {
                    item: actions::AlbumItem {
                        token: file.token.clone(),
                        as_photo: file.as_photo,
                        video: file.video.clone(),
                    },
                    name: file.name.clone(),
                    path: outbox_file(folder, random_id),
                    size: file.size,
                })
                .collect();
            actions::resend_staged_album(
                tg,
                handles,
                job.peer_id,
                files,
                caption,
                job.reply_to,
                job.topic_id,
                &job.random_ids,
            )
            .await
        }
        Payload::Voice { size } => {
            let path = outbox_file(folder, replay.random_id);
            if *size > 32 * 1024 * 1024 || tokio::fs::metadata(&path).await?.len() != *size {
                return Err(invalid());
            }
            let recording = tokio::fs::read(path).await?;
            Ok(vec![
                actions::send_voice_with_replay(
                    tg,
                    &handles.slot,
                    job.peer_id,
                    job.reply_to,
                    &recording,
                    job.topic_id,
                    Some(replay),
                )
                .await?,
            ])
        }
    }
}

type Account = (String, u64);
type PeerKey = (String, u64, i64);

#[derive(Default)]
pub(crate) struct Queue {
    active: Mutex<HashMap<Account, i64>>,
    suppressed: Mutex<HashMap<PeerKey, usize>>,
    sticky_suppressed: Mutex<HashSet<PeerKey>>,
    pub(crate) peer_epoch: Mutex<HashMap<PeerKey, u64>>,
    peer_locks: Mutex<HashMap<PeerKey, Arc<tokio::sync::Mutex<()>>>>,
    /// Per-(slot, generation) RW lock: submissions hold a read lock across
    /// `copy_staged_files` -> `enqueue_batch`, while orphan cleanup acquires
    /// a non-blocking `try_write_owned()` so active staging is never touched (#040).
    staging_locks: Mutex<HashMap<Account, Arc<tokio::sync::RwLock<()>>>>,
    wake: Notify,
}

pub(crate) struct PeerSuppressGuard<'a> {
    queue: &'a Queue,
    key: PeerKey,
    remote_confirmed: bool,
    local_cleaned: bool,
}

impl<'a> PeerSuppressGuard<'a> {
    pub(crate) fn mark_remote_confirmed(&mut self) {
        self.remote_confirmed = true;
    }

    pub(crate) fn complete_local_cleanup(&mut self) {
        self.local_cleaned = true;
        if let Ok(mut sticky) = self.queue.sticky_suppressed.lock() {
            sticky.remove(&self.key);
        }
    }
}

impl Drop for PeerSuppressGuard<'_> {
    fn drop(&mut self) {
        let stick = self.remote_confirmed && !self.local_cleaned;
        if stick {
            if let Ok(mut sticky) = self.queue.sticky_suppressed.lock() {
                sticky.insert(self.key.clone());
            }
        }
        if let Ok(mut map) = self.queue.suppressed.lock() {
            if let Some(count) = map.get_mut(&self.key) {
                if *count <= 1 {
                    map.remove(&self.key);
                } else {
                    *count -= 1;
                }
            }
        }
        // Wake the worker even when this peer stays sticky-suppressed so other
        // peers' queued jobs do not stall waiting on a wake signal.
        self.queue.wake.notify_one();
    }
}

struct Lease<'a> {
    queue: &'a Queue,
    account: Account,
}

impl Drop for Lease<'_> {
    fn drop(&mut self) {
        if let Ok(mut active) = self.queue.active.lock() {
            active.remove(&self.account);
        }
    }
}

impl Queue {
    pub(crate) fn suppress_peer(
        &self,
        slot: &str,
        generation: u64,
        peer_id: i64,
    ) -> PeerSuppressGuard<'_> {
        let key = (slot.to_owned(), generation, peer_id);
        if let Ok(mut map) = self.suppressed.lock() {
            *map.entry(key.clone()).or_insert(0) += 1;
        }
        PeerSuppressGuard {
            queue: self,
            key,
            remote_confirmed: false,
            local_cleaned: false,
        }
    }

    pub(crate) fn is_suppressed(&self, slot: &str, generation: u64, peer_id: i64) -> bool {
        let key = (slot.to_owned(), generation, peer_id);
        self.suppressed
            .lock()
            .map(|map| map.contains_key(&key))
            .unwrap_or(false)
            || self
                .sticky_suppressed
                .lock()
                .map(|map| map.contains(&key))
                .unwrap_or(false)
    }

    pub(crate) fn peer_lock(
        &self,
        slot: &str,
        generation: u64,
        peer_id: i64,
    ) -> Arc<tokio::sync::Mutex<()>> {
        let key = (slot.to_owned(), generation, peer_id);
        let mut map = self
            .peer_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if map.len() > 256 {
            map.retain(|k, lock| k == &key || Arc::strong_count(lock) > 1);
        }
        Arc::clone(
            map.entry(key)
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        )
    }

    pub(crate) fn peer_epoch_for(&self, slot: &str, generation: u64, peer_id: i64) -> u64 {
        let key = (slot.to_owned(), generation, peer_id);
        self.peer_epoch
            .lock()
            .map(|map| map.get(&key).copied().unwrap_or(0))
            .unwrap_or(0)
    }

    fn staging_lock(&self, slot: &str, generation: u64) -> Arc<tokio::sync::RwLock<()>> {
        let key = (slot.to_owned(), generation);
        let mut map = self
            .staging_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if map.len() > 64 {
            map.retain(|k, lock| k == &key || Arc::strong_count(lock) > 1);
        }
        Arc::clone(
            map.entry(key)
                .or_insert_with(|| Arc::new(tokio::sync::RwLock::new(()))),
        )
    }

    fn blocked_peers(&self, slot: &str, generation: u64) -> Vec<i64> {
        let mut peers: Vec<i64> = self
            .suppressed
            .lock()
            .map(|map| {
                map.keys()
                    .filter(|(s, g, _)| s == slot && *g == generation)
                    .map(|(_, _, peer_id)| *peer_id)
                    .collect()
            })
            .unwrap_or_default();
        if let Ok(sticky) = self.sticky_suppressed.lock() {
            for (s, g, peer_id) in sticky.iter() {
                if s == slot && *g == generation && !peers.contains(peer_id) {
                    peers.push(*peer_id);
                }
            }
        }
        peers
    }

    fn claim(
        &self,
        handles: &Handles,
        only: Option<i64>,
    ) -> Result<Option<(Job, Lease<'_>)>, UiError> {
        let account = (handles.slot.clone(), handles.generation);
        let blocked = self.blocked_peers(&handles.slot, handles.generation);
        let mut active = self.active.lock().map_err(UiError::internal)?;
        if active.contains_key(&account) {
            return Ok(None);
        }
        let job = next_ready_filtered(&handles.db, now(), &blocked)?;
        let Some(job) = job.filter(|job| {
            only.is_none_or(|id| job.id == id)
                && !self.is_suppressed(&handles.slot, handles.generation, job.peer_id)
        }) else {
            return Ok(None);
        };
        active.insert(account.clone(), job.id);
        Ok(Some((
            job,
            Lease {
                queue: self,
                account,
            },
        )))
    }
}

fn publish(handles: &Handles, job: &Job, messages: Vec<MessageRow>) {
    handles.ui.send(vec![UiEvent::OutgoingQueue {
        peer_id: job.peer_id,
        topic_id: job.topic_id,
        messages,
    }]);
}

fn retry_delay(error: &UiError, attempt: u32) -> Option<i64> {
    if let Some(wait) = error.wait_seconds {
        return Some(i64::from(wait.max(1)));
    }
    matches!(
        error.code.as_str(),
        "NETWORK"
            | "TIMEOUT"
            | "MSG_WAIT_FAILED"
            | "RPC_CALL_FAIL"
            | "INTERNAL_SERVER_ERROR"
            | "NOT_AUTHORIZED"
    )
    .then(|| i64::from((3u32 << attempt.min(5)).min(60)))
}

fn delivery_timeout(payload: &Payload) -> Duration {
    match payload {
        Payload::Text { .. } | Payload::Rich { .. } => Duration::from_secs(60),
        Payload::Files { .. } | Payload::Voice { .. } => Duration::from_secs(300),
    }
}

async fn process(
    tg: &Telegram,
    queue: &Queue,
    handles: &Handles,
    only: Option<i64>,
) -> Result<Option<Vec<MessageRow>>, UiError> {
    let Some((job, lease)) = queue.claim(handles, only)? else {
        return Ok(None);
    };
    let peer_lock = queue.peer_lock(&handles.slot, handles.generation, job.peer_id);
    let limit = delivery_timeout(&job.payload);
    let started = std::time::Instant::now();
    let folder = tg.outbox_folder(handles);
    let _peer_guard = tokio::time::timeout(limit, peer_lock.lock()).await.ok();
    let delivery = if _peer_guard.is_some() {
        publish(handles, &job, Vec::new());
        let remaining = limit.saturating_sub(started.elapsed());
        if remaining.is_zero() {
            Err(UiError::new("TIMEOUT", "outgoing delivery timed out"))
        } else {
            match tokio::time::timeout(remaining, deliver(tg, queue, handles, &folder, &job)).await
            {
                Ok(res) => res,
                Err(_) => Err(UiError::new("TIMEOUT", "outgoing delivery timed out")),
            }
        }
    } else {
        Err(UiError::new(
            "TIMEOUT",
            "outgoing delivery timed out waiting for peer lock",
        ))
    };
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return Ok(None);
    }
    let rows = settle_delivery(&handles.db, &folder, &job, delivery, now())?;
    drop(_peer_guard);
    drop(lease);
    publish(
        handles,
        &job,
        if only.is_none() {
            rows.clone().unwrap_or_default()
        } else {
            Vec::new()
        },
    );
    Ok(rows)
}

fn settle_delivery(
    db: &Db,
    folder: &Path,
    job: &Job,
    delivery: Result<Vec<MessageRow>, UiError>,
    at: i64,
) -> Result<Option<Vec<MessageRow>>, UiError> {
    let outcome = match delivery {
        // This ID was generated and stored before the first send. A repeat
        // acknowledgement can follow an accepted send whose reply was lost.
        Err(error) if error.code == "RANDOM_ID_DUPLICATE" => Ok(Vec::new()),
        other => other,
    };
    let rows = match outcome {
        Ok(mut rows) => {
            // Telegram may acknowledge without providing a message ID. The
            // live stream will show the real row, so avoid a second local copy.
            rows.retain(|row| row.id > 0);
            remove(db, job.id)?;
            discard_files(folder, job.staged_ids());
            Some(rows)
        }
        Err(error) => {
            if error.code == "OUTBOX_ABORTED" || get(db, job.id)?.is_none() {
                discard_files(folder, job.staged_ids());
                return Ok(None);
            }
            if error.code == "OUTBOX_PAUSED" {
                defer_paused(db, job.id, at + 1)?;
                return Ok(None);
            }
            if let Some(delay) = retry_delay(&error, job.attempt) {
                defer(db, job.id, at + delay)?;
            } else {
                fail(db, job.id, &error.code)?;
            }
            None
        }
    };
    Ok(rows)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QueueEntry {
    id: i64,
    label: String,
    error: Option<String>,
    sending: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Receipt {
    queued: bool,
    messages: Vec<MessageRow>,
}

fn staging_epoch(raw: Option<&str>, generation: u64, peer_id: i64) -> Option<u64> {
    let trimmed = raw?.trim();
    let mut parts = trimmed.split(':');
    let token_gen = parts.next()?.parse::<u64>().ok()?;
    let token_peer = parts.next()?.parse::<i64>().ok()?;
    let token_epoch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() || token_gen != generation || token_peer != peer_id {
        return None;
    }
    Some(token_epoch)
}

#[tauri::command]
pub(crate) async fn outgoing_staging_generation(
    window: Window,
    tg: State<'_, Telegram>,
    queue: State<'_, Queue>,
    slot: String,
    peer_id: Option<i64>,
) -> Result<String, UiError> {
    ensure_main_window(&window)?;
    let handles = tg.handles_for(&slot).await?;
    let Some(pid) = peer_id else {
        return Err(UiError::new(
            "PEER_REQUIRED",
            "peer_id is required to issue a staging token",
        ));
    };
    let epoch = queue.peer_epoch_for(&handles.slot, handles.generation, pid);
    Ok(format!("{}:{pid}:{epoch}", handles.generation))
}

#[tauri::command]
pub(crate) async fn submit_outgoing(
    window: Window,
    tg: State<'_, Telegram>,
    queue: State<'_, Queue>,
    slot: String,
    peer_id: i64,
    topic_id: Option<i32>,
    reply_to: Option<i32>,
    submission: Submission,
    staging_generation: Option<String>,
) -> Result<Receipt, UiError> {
    ensure_main_window(&window)?;
    crate::forum::validate_optional_topic(peer_id, topic_id)?;
    let handles = tg.handles_for(&slot).await?;
    let is_media = matches!(
        &submission,
        Submission::Files { .. } | Submission::FileGroups { .. } | Submission::Voice { .. }
    );
    let staged_epoch = staging_epoch(staging_generation.as_deref(), handles.generation, peer_id);
    if is_media && staged_epoch.is_none() {
        return Err(UiError::new(
            "ACCOUNT_GONE",
            "the account or chat changed while staging attachments",
        ));
    }
    let initial_epoch = staged_epoch
        .unwrap_or_else(|| queue.peer_epoch_for(&handles.slot, handles.generation, peer_id));
    let parts: Vec<_> = match submission {
        Submission::FileGroups { groups } if !groups.is_empty() => groups
            .into_iter()
            .enumerate()
            .map(|(index, group)| {
                (
                    if index == 0 { reply_to } else { None },
                    Submission::Files {
                        caption: group.caption,
                        files: group.files,
                    },
                )
            })
            .collect(),
        other => vec![(reply_to, other)],
    };
    let mut pending = Vec::with_capacity(parts.len());
    let mut staged = Vec::new();
    let mut staged_ids = Vec::new();
    for (reply_to, submission) in parts {
        let (payload, mut files) = submission.prepare()?;
        let ids = actions::generate_random_ids(files.len().max(1));
        if !files.is_empty() {
            staged_ids.extend_from_slice(&ids);
            staged.append(&mut files);
        }
        pending.push(NewJob {
            reply_to,
            ids,
            payload,
        });
    }
    let folder = tg.outbox_folder(&handles);
    let staging_lock = queue.staging_lock(&handles.slot, handles.generation);
    let _staging_guard = if !staged.is_empty() {
        Some(staging_lock.clone().read_owned().await)
    } else {
        None
    };
    if !staged.is_empty() {
        let (folder, slot, ids, staged) = (
            folder.clone(),
            slot.clone(),
            staged_ids.clone(),
            staged.clone(),
        );
        let blocking_guard = staging_lock.read_owned().await;
        tauri::async_runtime::spawn_blocking(move || {
            let _guard = blocking_guard;
            copy_staged_files(&folder, &slot, &ids, &staged)
        })
        .await
        .map_err(UiError::internal)??;
    }
    let ids = {
        let epochs = queue.peer_epoch.lock().map_err(UiError::internal)?;
        let current_epoch = epochs
            .get(&(handles.slot.clone(), handles.generation, peer_id))
            .copied()
            .unwrap_or(0);
        if queue.is_suppressed(&handles.slot, handles.generation, peer_id)
            || current_epoch != initial_epoch
        {
            Err(UiError::new("CHAT_DELETED", "the chat was deleted or cleared"))
        } else if tg.slot_is_current(&handles.slot, handles.generation) {
            enqueue_batch(&handles.db, peer_id, topic_id, &pending, now())
        } else {
            Err(UiError::new("ACCOUNT_GONE", "the account was logged out"))
        }
    };
    let mut ids = match ids {
        Ok(ids) => ids.into_iter(),
        Err(error) => {
            discard_files(&folder, &staged_ids);
            return Err(error);
        }
    };
    for (token, _) in &staged {
        actions::discard_staged(&slot, token);
    }
    if ids.len() > 1 {
        // All groups are durable now. The worker can send them even if the
        // composer is closed while waiting for the first upload.
        handles.ui.send(vec![UiEvent::OutgoingQueue {
            peer_id,
            topic_id,
            messages: Vec::new(),
        }]);
        queue.wake.notify_one();
        return Ok(Receipt {
            queued: true,
            messages: Vec::new(),
        });
    }
    let rows = if tg.ready_outbox_slots().await.contains(&slot) {
        process(&tg, &queue, &handles, ids.next())
            .await
            .unwrap_or_else(|error| {
                tracing::warn!("could not process outgoing queue item: {}", error.code);
                None
            })
    } else {
        None
    };
    queue.wake.notify_one();
    Ok(Receipt {
        queued: rows.is_none(),
        messages: rows.unwrap_or_default(),
    })
}

#[tauri::command]
pub(crate) async fn outgoing_queue(
    window: Window,
    tg: State<'_, Telegram>,
    queue: State<'_, Queue>,
    slot: String,
    peer_id: i64,
    topic_id: Option<i32>,
) -> Result<Vec<QueueEntry>, UiError> {
    ensure_main_window(&window)?;
    let handles = tg.handles_for(&slot).await?;
    let active = queue.active.lock().map_err(UiError::internal)?;
    let sending = active
        .get(&(handles.slot.clone(), handles.generation))
        .copied();
    Ok(list(&handles.db, peer_id, topic_id)?
        .into_iter()
        .map(|job| QueueEntry {
            id: job.id,
            sending: sending == Some(job.id),
            error: job.error,
            label: match job.payload {
                Payload::Text { body, .. } => body,
                Payload::Rich { markdown } => markdown,
                Payload::Files { files, .. } => match files.as_slice() {
                    [file] => file.name.clone(),
                    _ => format!("Файлы ({})", files.len()),
                },
                Payload::Voice { .. } => "Голосовое сообщение".into(),
            },
        })
        .collect())
}

#[tauri::command]
pub(crate) async fn change_outgoing(
    window: Window,
    tg: State<'_, Telegram>,
    queue: State<'_, Queue>,
    slot: String,
    id: i64,
    cancel: bool,
) -> Result<(), UiError> {
    ensure_main_window(&window)?;
    let handles = tg.handles_for(&slot).await?;
    let active = queue.active.lock().map_err(UiError::internal)?;
    if active.get(&(handles.slot.clone(), handles.generation)) == Some(&id) {
        return Err(UiError::new("OUTBOX_SENDING", "Сообщение уже отправляется"));
    }
    let Some(job) = get(&handles.db, id)? else {
        return Ok(());
    };
    if cancel {
        cancel_job(&handles.db, id)?;
        discard_files(&tg.outbox_folder(&handles), job.staged_ids());
    } else {
        if job.error.as_deref().is_some_and(|e| {
            e.starts_with("CORRUPT_ROW") || e.starts_with("PEER_PURGE_")
        }) {
            return Err(UiError::new(
                "OUTBOX_NOT_RETRYABLE",
                "Сообщение нельзя отправить повторно: удалите его из очереди",
            ));
        }
        retry(&handles.db, id, now())?;
    }
    drop(active);
    publish(&handles, &job, Vec::new());
    queue.wake.notify_one();
    Ok(())
}

pub(crate) async fn work(app: tauri::AppHandle) {
    const MAX_CONCURRENT_SLOTS: usize = 4;
    const ORPHAN_SWEEP_INTERVAL: Duration = Duration::from_secs(60);
    let tg = app.state::<Telegram>();
    let queue = app.state::<Queue>();
    let tg_ref: &Telegram = &tg;
    let queue_ref: &Queue = &queue;
    let mut cursor: usize = 0;
    let mut reconciled: HashSet<(String, u64)> = HashSet::new();
    let mut last_orphan_sweep: HashMap<(String, u64), std::time::Instant> = HashMap::new();
    let mut inflight: HashSet<String> = HashSet::new();
    let mut ready: VecDeque<String> = VecDeque::new();
    let mut queued_ready: HashSet<String> = HashSet::new();
    let mut rescan_after_run: HashSet<String> = HashSet::new();
    let mut scan_requested = true;
    let mut running: FuturesUnordered<
        std::pin::Pin<Box<dyn std::future::Future<Output = (String, bool)> + Send + '_>>,
    > = FuturesUnordered::new();

    let mut tick = tokio::time::interval(Duration::from_secs(3));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let notified = queue_ref.wake.notified();
    tokio::pin!(notified);
    notified.as_mut().enable();

    loop {
        // #001: Only scan ready accounts when explicitly requested (startup, wake,
        // or 3s periodic tick) — never immediately re-scan after an empty pass!
        if scan_requested {
            scan_requested = false;
            let mut slots: Vec<String> = tg_ref.ready_outbox_slots().await.into_iter().collect();
            if !slots.is_empty() {
                let shift = cursor % slots.len();
                slots.rotate_left(shift);
                cursor = cursor.wrapping_add(1);
                for slot in slots {
                    if inflight.contains(&slot) {
                        rescan_after_run.insert(slot);
                    } else if queued_ready.insert(slot.clone()) {
                        ready.push_back(slot);
                    }
                }
            }
        }
        while running.len() < MAX_CONCURRENT_SLOTS {
            let Some(slot) = ready.pop_front() else {
                break;
            };
            queued_ready.remove(&slot);
            let Ok(handles) = tg_ref.handles_for(&slot).await else {
                continue;
            };
            let key = (handles.slot.clone(), handles.generation);
            reconciled.retain(|(s, g)| s != &handles.slot || *g == handles.generation);
            last_orphan_sweep.retain(|(s, g), _| s != &handles.slot || *g == handles.generation);
            if !inflight.insert(handles.slot.clone()) {
                continue;
            }
            if !reconciled.contains(&key) {
                match reconcile_peer_purge_pending(
                    &handles.db,
                    queue_ref,
                    &handles.slot,
                    handles.generation,
                ) {
                    Ok(()) => {
                        reconciled.insert(key.clone());
                    }
                    Err(err) => {
                        tracing::warn!(slot = %handles.slot, "outbox purge reconcile failed: {}", err.message);
                    }
                }
            }
            // #040: Startup + periodic orphan `.data` cleanup under non-blocking write lease.
            let due_sweep = last_orphan_sweep
                .get(&key)
                .is_none_or(|prev| prev.elapsed() >= ORPHAN_SWEEP_INTERVAL);
            if due_sweep {
                let lock = queue_ref.staging_lock(&handles.slot, handles.generation);
                if let Ok(_write_guard) = lock.try_write_owned() {
                    if tg_ref.slot_is_current(&handles.slot, handles.generation) {
                        let folder = tg_ref.outbox_folder(&handles);
                        if let Err(err) = reconcile_orphan_outbox_files(&handles.db, &folder, SystemTime::now()) {
                            tracing::warn!(slot = %handles.slot, "outbox orphan cleanup failed: {}", err.message);
                        } else {
                            last_orphan_sweep.insert(key, std::time::Instant::now());
                        }
                    }
                }
            }
            running.push(Box::pin(async move {
                let progressed = matches!(process(tg_ref, queue_ref, &handles, None).await, Ok(Some(_)));
                (handles.slot.clone(), progressed)
            }));
        }
        tokio::select! {
            _ = notified.as_mut() => {
                notified.set(queue_ref.wake.notified());
                notified.as_mut().enable();
                scan_requested = true;
            }
            _ = tick.tick() => {
                scan_requested = true;
            }
            done = running.next(), if !running.is_empty() => {
                if let Some((slot, progressed)) = done {
                    inflight.remove(&slot);
                    let rescan = rescan_after_run.remove(&slot);
                    if (progressed || rescan) && queued_ready.insert(slot.clone()) {
                        ready.push_back(slot);
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::chats as cache;

    fn text(body: &str) -> Payload {
        Payload::Text {
            body: body.into(),
            silent: false,
        }
    }

    fn enqueue(
        db: &Db,
        peer_id: i64,
        topic_id: Option<i32>,
        reply_to: Option<i32>,
        random_ids: &[i64],
        payload: &Payload,
        now: i64,
    ) -> Result<i64, UiError> {
        let conn = db.lock().unwrap();
        insert(&conn, peer_id, topic_id, reply_to, random_ids, payload, now)
    }

    #[test]
    fn restarts_retry_the_same_random_id_without_mixing_peers_or_topics() {
        let path = std::env::temp_dir().join(format!(
            "project_alpha-outbox-{}-{}.db",
            std::process::id(),
            actions::generate_random_ids(1)[0]
        ));
        let db = crate::store::open(&path).unwrap();
        let first = enqueue(
            &db,
            -1000000000010,
            Some(7),
            Some(8),
            &[111],
            &text("first"),
            100,
        )
        .unwrap();
        enqueue(
            &db,
            -1000000000010,
            Some(7),
            None,
            &[222],
            &text("second"),
            100,
        )
        .unwrap();
        let independent = enqueue(&db, 12, None, None, &[333], &text("other chat"), 100).unwrap();
        defer(&db, first, 140).unwrap();
        drop(db);

        let db = crate::store::open(&path).unwrap();
        let waiting = next_ready(&db, 125).unwrap().unwrap();
        assert_eq!(waiting.id, independent);
        remove(&db, independent).unwrap();
        assert!(next_ready(&db, 139).unwrap().is_none());
        let resumed = next_ready(&db, 140).unwrap().unwrap();
        assert_eq!(resumed.id, first);
        assert_eq!(resumed.random_ids, [111]);
        assert_eq!(resumed.topic_id, Some(7));
        assert_eq!(resumed.reply_to, Some(8));
        assert_eq!(resumed.attempt, 1);
        assert!(list(&db, -1000000000010, Some(9)).unwrap().is_empty());
        drop(db);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn terminal_failure_waits_for_explicit_retry_and_can_be_removed() {
        let db = crate::store::open(":memory:").unwrap();
        let first = enqueue(&db, 51, None, None, &[111], &text("first"), 100).unwrap();
        let second = enqueue(&db, 51, None, None, &[222], &text("second"), 100).unwrap();
        fail(&db, first, "CHAT_WRITE_FORBIDDEN").unwrap();
        assert_eq!(next_ready(&db, 101).unwrap().unwrap().id, second);
        assert_eq!(
            list(&db, 51, None).unwrap()[0].error.as_deref(),
            Some("CHAT_WRITE_FORBIDDEN")
        );
        retry(&db, first, 101).unwrap();
        assert_eq!(next_ready(&db, 101).unwrap().unwrap().id, first);
        remove(&db, first).unwrap();
        assert_eq!(next_ready(&db, 101).unwrap().unwrap().id, second);
    }

    #[test]
    fn a_rejected_group_does_not_commit_earlier_groups() {
        let db = crate::store::open(":memory:").unwrap();
        db.lock()
            .unwrap()
            .execute_batch(
                "CREATE TRIGGER reject_second BEFORE INSERT ON outgoing_queue
             WHEN NEW.reply_to = 99 BEGIN SELECT RAISE(FAIL, 'test rejection'); END;",
            )
            .unwrap();
        let mut jobs = [
            NewJob {
                reply_to: Some(5),
                ids: vec![111],
                payload: text("first group"),
            },
            NewJob {
                reply_to: Some(99),
                ids: vec![222],
                payload: text("second group"),
            },
        ];
        assert!(enqueue_batch(&db, 51, None, &jobs, 100).is_err());
        assert!(list(&db, 51, None).unwrap().is_empty());
        jobs[1].reply_to = None;
        let ids = enqueue_batch(&db, 51, None, &jobs, 100).unwrap();
        assert_eq!(
            list(&db, 51, None)
                .unwrap()
                .iter()
                .map(|job| job.id)
                .collect::<Vec<_>>(),
            ids
        );
    }

    #[test]
    fn staged_attachment_bytes_survive_reopen_and_partial_copy_is_rolled_back() {
        let slot = format!(
            "outbox-{}-{}",
            std::process::id(),
            actions::generate_random_ids(1)[0].unsigned_abs()
        );
        let root = std::env::temp_dir().join(format!("project_alpha-test-{slot}"));
        std::fs::create_dir(&root).unwrap();
        let folder = root.join("outbox");
        let db_path = root.join("chat.db");
        actions::stage_chunk(&slot, "a", b"image a", 0).unwrap();
        actions::stage_chunk(&slot, "b", b"image b", 0).unwrap();
        let random_ids = [101, 102];
        let staged = [("a".to_owned(), 7), ("b".to_owned(), 7)];
        assert!(
            copy_staged_files(
                &folder,
                &slot,
                &random_ids,
                &[staged[0].clone(), ("b".into(), 9)]
            )
            .is_err()
        );
        assert!(!outbox_file(&folder, 101).exists());
        copy_staged_files(&folder, &slot, &random_ids, &staged).unwrap();
        for (token, _) in &staged {
            actions::discard_staged(&slot, token);
        }

        let db = crate::store::open(&db_path).unwrap();
        let payload = Submission::Files {
            caption: "saved caption".into(),
            files: staged
                .iter()
                .map(|(token, size)| Attachment {
                    token: token.clone(),
                    name: format!("{token}.jpg"),
                    size: *size,
                    as_photo: true,
                    video: String::new(),
                })
                .collect(),
        }
        .prepare()
        .unwrap()
        .0;
        let id = enqueue(&db, 51, None, Some(4), &random_ids, &payload, 100).unwrap();
        drop(db);
        let db = crate::store::open(&db_path).unwrap();
        let restored = get(&db, id).unwrap().unwrap();
        assert_eq!(restored.random_ids, random_ids);
        assert_eq!(restored.reply_to, Some(4));
        assert_eq!(
            std::fs::read(outbox_file(&folder, 101)).unwrap(),
            b"image a"
        );
        assert_eq!(
            std::fs::read(outbox_file(&folder, 102)).unwrap(),
            b"image b"
        );
        remove(&db, id).unwrap();
        discard_files(&folder, &restored.random_ids);
        assert!(std::fs::read_dir(folder).unwrap().next().is_none());
        drop(db);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn retry_policy_honors_flood_wait_and_keeps_terminal_rejections_visible() {
        assert_eq!(retry_delay(&UiError::new("NETWORK", "offline"), 1), Some(6));
        assert_eq!(
            retry_delay(&UiError::new("NETWORK", "offline"), 10),
            Some(60)
        );
        let mut wait = UiError::new("FLOOD_WAIT", "wait");
        wait.wait_seconds = Some(600);
        assert_eq!(retry_delay(&wait, 3), Some(600));
        assert_eq!(
            retry_delay(&UiError::new("CHAT_WRITE_FORBIDDEN", "denied"), 0),
            None
        );
    }

    #[test]
    fn lost_ack_is_settled_by_the_same_id_and_general_keeps_forum_order() {
        let db = crate::store::open(":memory:").unwrap();
        let peer = -1000000000007;
        let folder = Path::new("");
        let first = enqueue(&db, peer, None, None, &[181], &text("web view closed"), 100).unwrap();
        let second = enqueue(
            &db,
            peer,
            Some(GENERAL_TOPIC),
            None,
            &[182],
            &text("later"),
            101,
        )
        .unwrap();
        assert_eq!(list(&db, peer, Some(GENERAL_TOPIC)).unwrap().len(), 2);

        let sent = next_ready(&db, 101).unwrap().unwrap();
        assert_eq!(sent.id, first);
        assert!(
            settle_delivery(
                &db,
                folder,
                &sent,
                Err(UiError::new("NETWORK", "reply lost")),
                101
            )
            .unwrap()
            .is_none()
        );
        assert!(next_ready(&db, 103).unwrap().is_none());
        let repeated = next_ready(&db, 104).unwrap().unwrap();
        assert_eq!(repeated.random_ids, [181]);
        assert_eq!(
            settle_delivery(
                &db,
                folder,
                &repeated,
                Err(UiError::new("RANDOM_ID_DUPLICATE", "already accepted")),
                104
            )
            .unwrap()
            .unwrap()
            .len(),
            0
        );
        assert!(get(&db, first).unwrap().is_none());
        assert_eq!(next_ready(&db, 104).unwrap().unwrap().id, second);
    }

    #[test]
    fn purge_peer_drops_target_peer_jobs_only() {
        let db = crate::store::open(":memory:").unwrap();
        let j1 = enqueue(&db, 10, None, None, &[201], &text("bye"), 100).unwrap();
        let j2 = enqueue(&db, 20, None, None, &[202], &text("keep"), 100).unwrap();
        remove_for_peer(&db, 10).unwrap();
        assert!(get(&db, j1).unwrap().is_none());
        assert!(get(&db, j2).unwrap().is_some());
    }

    #[test]
    fn suppress_peer_blocks_only_suppressed_peer_and_epoch_detects_purge() {
        let db = crate::store::open(":memory:").unwrap();
        let j1 = enqueue(&db, 10, None, None, &[301], &text("suppressed"), 100).unwrap();
        let j2 = enqueue(&db, 20, None, None, &[302], &text("other"), 101).unwrap();
        let queue = Queue::default();
        let e0 = queue.peer_epoch_for("1", 1, 10);

        {
            let _guard = queue.suppress_peer("1", 1, 10);
            assert!(queue.is_suppressed("1", 1, 10));
            let blocked = queue.blocked_peers("1", 1);
            let chosen = next_ready_filtered(&db, 105, &blocked).unwrap().unwrap();
            assert_eq!(chosen.id, j2);
        }

        assert!(!queue.is_suppressed("1", 1, 10));
        assert_eq!(next_ready_filtered(&db, 105, &[]).unwrap().unwrap().id, j1);

        {
            let mut epochs = queue.peer_epoch.lock().unwrap();
            *epochs.entry(("1".to_owned(), 1, 10)).or_insert(0) += 1;
            remove_for_peer(&db, 10).unwrap();
        }
        assert_ne!(queue.peer_epoch_for("1", 1, 10), e0);
        assert!(get(&db, j1).unwrap().is_none());
        assert!(get(&db, j2).unwrap().is_some());

        let root = std::env::temp_dir().join(format!("project_alpha-outbox-abort-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(outbox_file(&root, 999), b"staged").unwrap();
        let phantom = Job {
            id: 9999,
            peer_id: 10,
            topic_id: None,
            reply_to: None,
            random_ids: vec![999],
            payload: Payload::Voice { size: 6 },
            attempt: 0,
            error: None,
        };
        assert!(
            settle_delivery(
                &db,
                &root,
                &phantom,
                Err(UiError::new("OUTBOX_ABORTED", "cancelled")),
                110
            )
            .unwrap()
            .is_none()
        );
        assert!(!outbox_file(&root, 999).exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn delete_coordination_waits_for_inflight_rejects_late_stage_and_rolls_back_on_db_error() {
        let db = crate::store::open(":memory:").unwrap();
        let peer_id = 55;
        {
            let mut conn = db.lock().unwrap();
            cache::forget_chat(&mut conn, peer_id).unwrap();
        }
        let j_inflight = enqueue(&db, peer_id, None, None, &[401], &text("in-flight"), 100).unwrap();
        let j_queued = enqueue(&db, peer_id, Some(9), None, &[402], &text("queued"), 101).unwrap();

        let queue = Arc::new(Queue::default());
        let pre_stage_epoch = queue.peer_epoch_for("1", 7, peer_id);
        assert_eq!(staging_epoch(Some(&format!("7:{peer_id}:0")), 7, peer_id), Some(0));

        // Ordering 1: in-flight delivery holds peer_lock while delete starts.
        let lock = queue.peer_lock("1", 7, peer_id);
        let in_flight_guard = lock.lock().await;
        let q_del = Arc::clone(&queue);
        let del_started = Arc::new(tokio::sync::Notify::new());
        let del_started_tx = Arc::clone(&del_started);
        let del_handle = tokio::spawn(async move {
            let _suppress = q_del.suppress_peer("1", 7, peer_id);
            del_started_tx.notify_one();
            let peer_mutex = q_del.peer_lock("1", 7, peer_id);
            let _guard = peer_mutex.lock().await;
        });

        del_started.notified().await;
        // New queued job is suppressed while delete waits on in-flight delivery.
        assert!(queue.is_suppressed("1", 7, peer_id));
        let blocked = queue.blocked_peers("1", 7);
        assert!(next_ready_filtered(&db, 105, &blocked).unwrap().is_none());

        // In-flight delivery completes and releases peer_lock -> delete completes and clears both chat + queue atomically.
        remove(&db, j_inflight).unwrap();
        drop(in_flight_guard);
        del_handle.await.unwrap();

        let purged = {
            let mut epochs = queue.peer_epoch.lock().unwrap();
            let entry = epochs.entry(("1".to_owned(), 7, peer_id)).or_insert(0);
            *entry = entry.saturating_add(1);
            let mut conn = db.lock().unwrap();
            cache::clear_or_archive_chat_with_outbox(&mut conn, peer_id, false).unwrap()
        };
        assert_eq!(purged, vec![(Some(9), vec![402])]);
        assert!(get(&db, j_queued).unwrap().is_none());

        // Ordering 2: late attachment stage holding pre_stage_epoch sees epoch mismatch.
        assert_ne!(queue.peer_epoch_for("1", 7, peer_id), pre_stage_epoch);

        // Ordering 3: SQLite failure during atomic clear rolls back both tables cleanly.
        let j_keep = enqueue(&db, peer_id, None, None, &[403], &text("keep-on-err"), 110).unwrap();
        {
            let mut conn = db.lock().unwrap();
            conn.execute_batch("DROP TABLE local_pins;").unwrap();
            let res = cache::clear_or_archive_chat_with_outbox(&mut conn, peer_id, true);
            assert!(res.is_err());
        }
        assert!(get(&db, j_keep).unwrap().is_some(), "rollback must preserve outgoing_queue row");
    }

    #[test]
    fn sticky_suppression_persists_after_confirmed_delete_when_local_cleanup_fails() {
        let queue = Queue::default();

        // Pre-confirm drop releases suppression (e.g., RPC failed before Telegram deleted).
        {
            let _guard = queue.suppress_peer("1", 2, 99);
            assert!(queue.is_suppressed("1", 2, 99));
        }
        assert!(!queue.is_suppressed("1", 2, 99));
        assert!(!queue.blocked_peers("1", 2).contains(&99));

        // Post-confirm drop without local cleanup keeps queue suppressed cleanly.
        {
            let mut guard = queue.suppress_peer("1", 2, 99);
            guard.mark_remote_confirmed();
        }
        assert!(queue.is_suppressed("1", 2, 99));
        assert!(queue.blocked_peers("1", 2).contains(&99));

        // Succeeding on retry lifts sticky suppression.
        {
            let mut guard = queue.suppress_peer("1", 2, 99);
            guard.mark_remote_confirmed();
            guard.complete_local_cleanup();
        }
        assert!(!queue.is_suppressed("1", 2, 99));
        assert!(!queue.blocked_peers("1", 2).contains(&99));
    }

    #[test]
    fn staging_epoch_requires_matching_generation_and_peer() {
        assert_eq!(staging_epoch(Some("7:42:3"), 7, 42), Some(3));
        assert_eq!(staging_epoch(Some("7:42"), 7, 42), None);
        assert_eq!(staging_epoch(Some("7"), 7, 42), None);
        assert_eq!(staging_epoch(Some("8:42:3"), 7, 42), None);
        assert_eq!(staging_epoch(Some("7:99:3"), 7, 42), None);
        assert_eq!(staging_epoch(Some("7:42:3:extra"), 7, 42), None);
        assert_eq!(staging_epoch(None, 7, 42), None);
    }

    #[test]
    fn peer_purge_pending_hides_rows_across_restart_and_clear_restores_them() {
        let path = std::env::temp_dir().join(format!(
            "project_alpha-outbox-purge-pending-{}-{}.db",
            std::process::id(),
            actions::generate_random_ids(1)[0].unsigned_abs()
        ));
        let db = crate::store::open(&path).unwrap();
        let target_pending = enqueue(&db, 10, None, None, &[501], &text("pending"), 100).unwrap();
        let target_failed = enqueue(&db, 10, None, None, &[502], &text("failed"), 100).unwrap();
        let other_peer = enqueue(&db, 20, None, None, &[503], &text("other"), 101).unwrap();
        fail(&db, target_failed, "CHAT_WRITE_FORBIDDEN").unwrap();

        mark_peer_purge_pending(&db, 10).unwrap();
        confirm_peer_purge(&db, 10).unwrap();
        drop(db);

        // Across restart + reconcile, confirmed purge stays hidden while other_peer is ready.
        let db = crate::store::open(&path).unwrap();
        let q = Queue::default();
        reconcile_peer_purge_pending(&db, &q, "s", 1).unwrap();
        let ready = next_ready(&db, 105).unwrap().unwrap();
        assert_eq!(ready.id, other_peer);
        remove(&db, other_peer).unwrap();
        assert!(next_ready(&db, 105).unwrap().is_none());
        assert_eq!(
            get(&db, target_pending).unwrap().unwrap().error.as_deref(),
            Some(PEER_PURGE_CONFIRMED)
        );
        assert_eq!(
            get(&db, target_failed).unwrap().unwrap().error.as_deref(),
            Some("CHAT_WRITE_FORBIDDEN")
        );

        // A rollback after a prior confirmed remote purge must NOT release the durable hold.
        clear_peer_purge_pending(&db, 10).unwrap();
        assert!(next_ready(&db, 105).unwrap().is_none());
        assert_eq!(
            get(&db, target_pending).unwrap().unwrap().error.as_deref(),
            Some(PEER_PURGE_CONFIRMED)
        );
        assert_eq!(
            get(&db, target_failed).unwrap().unwrap().error.as_deref(),
            Some("CHAT_WRITE_FORBIDDEN")
        );

        // A new job enqueued for a peer with an active PEER_PURGE_CONFIRMED hold must NOT be
        // selected by next_ready, and cancelling the older held row must transfer the hold
        // onto the newer row rather than releasing it before local cleanup completes.
        let blocked_new = enqueue(&db, 10, None, None, &[504], &text("blocked"), 102).unwrap();
        assert!(next_ready(&db, 105).unwrap().is_none());
        cancel_job(&db, target_pending).unwrap();
        assert!(next_ready(&db, 105).unwrap().is_none());
        assert_eq!(
            get(&db, blocked_new).unwrap().unwrap().error.as_deref(),
            Some(PEER_PURGE_CONFIRMED)
        );
        // Even if every queued row for peer 10 is cancelled, the independent peer_purge_holds
        // record still blocks later enqueues until local cleanup succeeds.
        cancel_job(&db, blocked_new).unwrap();
        let after_cancel = enqueue(&db, 10, None, None, &[506], &text("after-cancel"), 103).unwrap();
        assert!(next_ready(&db, 105).unwrap().is_none());
        assert_eq!(get(&db, after_cancel).unwrap().unwrap().error.as_deref(), None);
        remove_for_peer(&db, 10).unwrap();

        // Fresh pre-RPC rollback on a peer with no prior purge hold restores PEER_PURGE_PRE_RPC rows cleanly.
        let fresh_retry = enqueue(&db, 30, None, None, &[505], &text("fresh"), 102).unwrap();
        mark_peer_purge_pending(&db, 30).unwrap();
        assert_eq!(
            get(&db, fresh_retry).unwrap().unwrap().error.as_deref(),
            Some(PEER_PURGE_PRE_RPC)
        );
        clear_peer_purge_pending(&db, 30).unwrap();
        let restored = next_ready(&db, 105).unwrap().unwrap();
        assert_eq!(restored.id, fresh_retry);

        // Live suppressed peer must survive reconcile; stale pre-RPC fails closed
        // into PEER_PURGE_INTERRUPTED once no live guard holds it so a crash
        // between remote delete_dialog and local confirmation can never auto-send.
        let guard = q.suppress_peer("s", 1, 30);
        mark_peer_purge_pending(&db, 30).unwrap();
        reconcile_peer_purge_pending(&db, &q, "s", 1).unwrap();
        assert_eq!(
            get(&db, fresh_retry).unwrap().unwrap().error.as_deref(),
            Some(PEER_PURGE_PRE_RPC)
        );
        drop(guard);
        reconcile_peer_purge_pending(&db, &q, "s", 1).unwrap();
        assert!(next_ready(&db, 105).unwrap().is_none());
        assert_eq!(
            get(&db, fresh_retry).unwrap().unwrap().error.as_deref(),
            Some(PEER_PURGE_INTERRUPTED)
        );
        // Rolling back a failed retry must preserve PEER_PURGE_INTERRUPTED as well.
        mark_peer_purge_pending(&db, 30).unwrap();
        assert_eq!(
            get(&db, fresh_retry).unwrap().unwrap().error.as_deref(),
            Some(PEER_PURGE_INTERRUPTED)
        );
        clear_peer_purge_pending(&db, 30).unwrap();
        assert_eq!(
            get(&db, fresh_retry).unwrap().unwrap().error.as_deref(),
            Some(PEER_PURGE_INTERRUPTED)
        );
        // Retrying deletion and confirming upgrades PEER_PURGE_INTERRUPTED -> PEER_PURGE_CONFIRMED.
        confirm_peer_purge(&db, 30).unwrap();
        assert_eq!(
            get(&db, fresh_retry).unwrap().unwrap().error.as_deref(),
            Some(PEER_PURGE_CONFIRMED)
        );

        drop(db);
        let _ = std::fs::remove_file(path);
    }

    #[tokio::test]
    async fn sticky_drop_still_wakes_worker() {
        let q = Queue::default();
        {
            let mut g = q.suppress_peer("s", 1, 7);
            g.mark_remote_confirmed();
        }
        assert!(q.is_suppressed("s", 1, 7));
        tokio::time::timeout(Duration::from_millis(200), q.wake.notified())
            .await
            .expect("worker must be woken even on sticky suppression");
    }

    #[test]
    fn wave3_outbox_priority_prefers_other_peer_text_while_preserving_same_peer_fifo() {
        let db = crate::store::open(":memory:").unwrap();
        // Peer 10 enqueues heavy file first, then text for Peer 10, then text for Peer 20.
        let file_p10 = enqueue(
            &db,
            10,
            None,
            None,
            &[101],
            &Payload::Voice { size: 4096 },
            100,
        )
        .unwrap();
        let text_p10 = enqueue(&db, 10, None, None, &[102], &text("after voice"), 100).unwrap();
        let text_p20 = enqueue(&db, 20, None, None, &[201], &text("fast text"), 100).unwrap();

        // Across peers, Peer 20 text jumps ahead of unstarted Peer 10 voice upload.
        let first = next_ready(&db, 100).unwrap().unwrap();
        assert_eq!(first.id, text_p20);
        remove(&db, first.id).unwrap();

        // Within Peer 10, FIFO is strictly preserved: voice MUST go before text!
        let second = next_ready(&db, 100).unwrap().unwrap();
        assert_eq!(second.id, file_p10);
        remove(&db, second.id).unwrap();

        let third = next_ready(&db, 100).unwrap().unwrap();
        assert_eq!(third.id, text_p10);
    }

    #[test]
    fn wave3_orphan_reconcile_cleans_only_old_unreferenced_data_files() {
        let db = crate::store::open(":memory:").unwrap();
        let folder = std::env::temp_dir().join(format!("project_alpha-outbox-orphans-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&folder);
        std::fs::create_dir_all(&folder).unwrap();

        // Queued job (including negative random_id and failed job) must survive!
        let neg_id: i64 = -42;
        let failed_id =
            enqueue(&db, 10, None, None, &[neg_id], &Payload::Voice { size: 5 }, 100).unwrap();
        fail(&db, failed_id, "PERM_ERR").unwrap();
        std::fs::write(outbox_file(&folder, neg_id), b"alive").unwrap();

        // Unreferenced orphan .data file + non-outbox stray file.
        let orphan = outbox_file(&folder, 7777);
        std::fs::write(&orphan, b"orphan").unwrap();
        let stray = folder.join("notes.txt");
        std::fs::write(&stray, b"keep").unwrap();

        // Fresh orphan (now = current time) must survive grace window.
        let removed_fresh = reconcile_orphan_outbox_files(&db, &folder, SystemTime::now()).unwrap();
        assert_eq!(removed_fresh, 0);
        assert!(orphan.exists());

        // Old orphan (now = +120s) is removed; referenced failed job & stray survive.
        let future = SystemTime::now() + Duration::from_secs(120);
        let removed_old = reconcile_orphan_outbox_files(&db, &folder, future).unwrap();
        assert_eq!(removed_old, 1);
        assert!(!orphan.exists());
        assert!(outbox_file(&folder, neg_id).exists());
        assert!(stray.exists());

        drop(db);
        let _ = std::fs::remove_dir_all(&folder);
    }

    #[test]
    fn corrupt_outbox_row_is_isolated_and_does_not_block_subsequent_jobs() {
        let db = crate::store::open(":memory:").unwrap();
        // Put the corrupt job and the valid successor in the SAME peer/topic lane.
        let bad_id = enqueue(&db, 10, None, None, &[101], &text("will corrupt"), 100).unwrap();
        let good_id = enqueue(&db, 10, None, None, &[202], &text("valid successor"), 100).unwrap();
        {
            let conn = db.lock().unwrap();
            conn.execute(
                "UPDATE outgoing_queue SET payload = '{not-json' WHERE id = ?1",
                params![bad_id],
            )
            .unwrap();
        }

        let picked = next_ready(&db, 100)
            .unwrap()
            .expect("valid successor in same peer lane must be picked immediately");
        assert_eq!(picked.id, good_id);

        let err_col: Option<String> = {
            let conn = db.lock().unwrap();
            conn.query_row(
                "SELECT error FROM outgoing_queue WHERE id = ?1",
                params![bad_id],
                |r| r.get(0),
            )
            .unwrap()
        };
        assert!(
            err_col.as_deref().is_some_and(|e| e.starts_with("CORRUPT_ROW:")),
            "corrupt row should be marked with CORRUPT_ROW error, got {err_col:?}"
        );
    }
}
