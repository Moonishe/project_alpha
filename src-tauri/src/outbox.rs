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
use rustc_hash::FxHashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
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
    if replay.is_some_and(|replay| handles.generation != replay.generation) {
        return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
    }
    tg.ensure_send_current(handles)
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
        #[serde(default, skip_serializing_if = "Option::is_none")]
        link_preview: Option<crate::link_preview::LinkPreviewOptions>,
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
    #[serde(default)]
    spoiler: bool,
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
        #[serde(default, rename = "linkPreview")]
        link_preview: Option<crate::link_preview::LinkPreviewOptions>,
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
            Self::Text { body, silent, link_preview } => {
                chats::prepare_text(&body)?;
                if let Some(preview) = &link_preview { preview.validate()?; }
                Payload::Text { body, silent, link_preview }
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
                if !(1..=VOICE_LIMIT).contains(&size) {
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

#[derive(Clone)]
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
        if self.error.as_deref() == Some("CORRUPT_ROW") {
            return &self.random_ids;
        }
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

/// Older databases may contain a queued purge marker before the startup
/// reconciler has copied it into the peer hold table. Honor both formats
/// in the same transaction as the submission or manual retry.
fn peer_hold(conn: &rusqlite::Connection, peer_id: i64) -> rusqlite::Result<Option<String>> {
    conn.prepare_cached(
        "SELECT state FROM peer_purge_holds WHERE peer_id = ?1
         UNION ALL
         SELECT error FROM outgoing_queue WHERE peer_id = ?1 AND error IN (?2, ?3, ?4, ?5)
         LIMIT 1",
    )?
    .query_row(
        params![
            peer_id, PEER_PURGE_PRE_RPC, PEER_PURGE_CONFIRMED, PEER_PURGE_PENDING,
            PEER_PURGE_INTERRUPTED,
        ],
        |row| row.get(0),
    )
    .optional()
}

fn check_peer_hold(conn: &rusqlite::Connection, peer_id: i64) -> Result<(), UiError> {
    if peer_hold(conn, peer_id)?.is_some() {
        return Err(UiError::new(
            "OUTBOX_NOT_RETRYABLE",
            "Отправка остановлена из-за незавершённой очистки чата",
        ));
    }
    Ok(())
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
    // After a restart the in-memory suppression guard is gone, but a durable
    // hold still prevents the worker from ever selecting this peer. Don't
    // accept a new draft into an indefinitely blocked lane or lose it on purge.
    check_peer_hold(&tx, peer_id)?;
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
    // Persisted JSON can decode yet still be unusable for idempotent replay.
    // Treat it like any other damaged row before it can claim a peer lane.
    let random_ids: Vec<i64> = json(row, 4)?;
    let payload: Payload = json(row, 5)?;
    let expected = match &payload {
        Payload::Files { files, .. } => files.len(),
        _ => 1,
    };
    if !(1..=10).contains(&expected)
        || random_ids.len() != expected
        || random_ids.iter().enumerate().any(|(i, id)| *id == 0 || random_ids[..i].contains(id))
    {
        return Err(rusqlite::Error::FromSqlConversionFailure(
            4,
            rusqlite::types::Type::Text,
            "invalid outgoing random IDs".into(),
        ));
    }
    Ok(Job {
        id: row.get(0)?,
        peer_id: row.get(1)?,
        topic_id: row.get(2)?,
        reply_to: row.get(3)?,
        random_ids,
        payload,
        attempt: row.get(6)?,
        error: row.get(7)?,
    })
}

const MAX_LIGHTWEIGHT_STREAK: u8 = 4;

#[cfg(test)]
fn next_ready_filtered(db: &Db, now: i64, blocked_peers: &[i64]) -> Result<Option<Job>, UiError> {
    next_ready_with_fairness(db, now, blocked_peers, false)
}

#[cfg(test)]
fn next_ready_with_fairness(
    db: &Db,
    now: i64,
    blocked_peers: &[i64],
    prefer_oldest_fifo: bool,
) -> Result<Option<Job>, UiError> {
    crate::chats::with_db(db, |conn| {
        next_ready_with_fairness_in(conn, now, blocked_peers, prefer_oldest_fifo)
    })
}

async fn next_ready_with_fairness_async(
    db: &Db,
    now: i64,
    blocked_peers: Vec<i64>,
    prefer_oldest_fifo: bool,
) -> Result<Option<Job>, UiError> {
    crate::chats::with_db_async(db, move |conn| {
        next_ready_with_fairness_in(conn, now, &blocked_peers, prefer_oldest_fifo)
    })
    .await
}

fn next_ready_with_fairness_in(
    conn: &rusqlite::Connection,
    now: i64,
    blocked_peers: &[i64],
    prefer_oldest_fifo: bool,
) -> rusqlite::Result<Option<Job>> {
    // Loop so that isolating a corrupt lane head immediately unblocks the next
    // valid job in the same peer/topic lane without waiting for another tick.
    for _ in 0..32 {
        let mut corrupt_rows: Vec<(i64, String)> = Vec::new();
        let best = {
            static READY_SQL: LazyLock<String> = LazyLock::new(|| format!(
                "SELECT {COLUMNS} FROM outgoing_queue job
                 WHERE job.error IS NULL AND job.next_try <= ?1 AND NOT EXISTS (
                     SELECT 1 FROM peer_purge_holds h WHERE h.peer_id = job.peer_id
                 ) AND NOT EXISTS (
                     SELECT 1 FROM outgoing_queue held WHERE held.peer_id = job.peer_id
                         AND held.error IN (?2, ?3, ?4, ?5)
                 ) AND NOT EXISTS (
                     SELECT 1 FROM outgoing_queue earlier WHERE earlier.id < job.id
                         AND earlier.peer_id = job.peer_id
                         AND COALESCE(earlier.topic_id, {GENERAL_TOPIC}) = COALESCE(job.topic_id, {GENERAL_TOPIC})
                         AND earlier.error IS NULL
                 ) ORDER BY job.id"
            ));
            let mut query = conn.prepare_cached(&READY_SQL)?;
            let mut rows = query.query(params![
                now,
                PEER_PURGE_PRE_RPC,
                PEER_PURGE_CONFIRMED,
                PEER_PURGE_PENDING,
                PEER_PURGE_INTERRUPTED
            ])?;
            // Keep strict FIFO per peer (each peer's oldest eligible lane head),
            // then prioritize lightweight text/rich over unstarted heavy uploads
            // across different peers.
            let mut seen_peers: FxHashSet<i64> = FxHashSet::default();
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
                    Some(prev) if prefer_oldest_fifo => job.id < prev.id,
                    Some(prev) => {
                        (job.delivery_class(), job.id) < (prev.delivery_class(), prev.id)
                    }
                };
                if better {
                    best = Some(job);
                    if prefer_oldest_fifo || best.as_ref().is_some_and(|j| j.delivery_class() == 0) {
                        // Rows arrive ordered by id ASC; the first eligible peer head
                        // (or first class-0 head when prioritizing lightweight) is optimal.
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
}

#[cfg(test)]
fn next_ready(db: &Db, now: i64) -> Result<Option<Job>, UiError> {
    next_ready_filtered(db, now, &[])
}

// Management must keep working even before the scheduler quarantines a bad
// row. The scheduler always uses from_row when claiming a job.
fn management_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Job> {
    if let Ok(job) = from_row(row) {
        return Ok(job);
    }
    let ids = row.get_ref(4)?.as_str().ok()
        .and_then(|raw| serde_json::from_str(raw).ok())
        .unwrap_or_default();
    Ok(Job {
        id: row.get(0)?,
        peer_id: row.get(1)?,
        topic_id: row.get(2).unwrap_or(None),
        reply_to: None,
        random_ids: ids,
        payload: Payload::Text {
            body: "Повреждённое сообщение".into(),
            silent: false,
            link_preview: None,
        },
        attempt: 0,
        error: Some("CORRUPT_ROW".into()),
    })
}

fn get(db: &Db, id: i64) -> Result<Option<Job>, UiError> {
    crate::chats::with_db(db, |conn| {
        conn.prepare_cached(&format!(
            "SELECT {COLUMNS} FROM outgoing_queue job WHERE job.id = ?1"
        ))?
        .query_row([id], management_row)
        .optional()
    })
}

fn list(db: &Db, peer_id: i64, topic_id: Option<i32>) -> Result<Vec<Job>, UiError> {
    crate::chats::with_db(db, |conn| {
        let hold = peer_hold(conn, peer_id)?;
        let mut query = conn.prepare_cached(&format!(
            "SELECT {COLUMNS} FROM outgoing_queue job WHERE job.peer_id = ?1
             AND (?2 IS NULL OR COALESCE(job.topic_id, ?3) = ?2) ORDER BY job.id"
        ))?;
        query
            .query_map(params![peer_id, topic_id, GENERAL_TOPIC], |row| {
                let mut job = management_row(row)?;
                if let Some(state) = &hold {
                    job.error = Some(state.clone());
                }
                Ok(job)
            })?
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
            "UPDATE outgoing_queue SET next_try = MAX(next_try, ?2) WHERE id = ?1 AND error IS NULL",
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
    let mut conn = db.lock().map_err(UiError::internal)?;
    let tx = conn.transaction()?;
    let peer: Option<i64> = tx.prepare_cached(
        "SELECT peer_id FROM outgoing_queue WHERE id = ?1",
    )?.query_row([id], |row| row.get(0)).optional()?;
    if let Some(peer_id) = peer {
        check_peer_hold(&tx, peer_id)?;
        // An already retried job can be waiting for FLOOD_WAIT by the time a
        // second click from another pane reaches us. Keep that deadline intact.
        tx.execute(
            "UPDATE outgoing_queue SET error = NULL, next_try = ?2
             WHERE id = ?1 AND error IS NOT NULL AND error NOT GLOB 'CORRUPT_ROW*'",
            params![id, now],
        )?;
    }
    tx.commit()?;
    Ok(())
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
                // The last legacy row may be the only durable record of a purge.
                // Removing a job never means the user confirmed the purge finished.
                tx.execute(
                    "INSERT INTO peer_purge_holds (peer_id, state) VALUES (?1, ?2)
                     ON CONFLICT(peer_id) DO NOTHING",
                    params![peer_id, err],
                )?;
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

fn mark_peer_purge_pending_in(
    conn: &mut rusqlite::Connection,
    peer_id: i64,
) -> rusqlite::Result<()> {
    let tx = conn.transaction()?;
    // Both callers hold the peer lock. An older PRE_RPC here belongs to
    // an attempt with unknown outcome, even before the next app restart.
    // A rejection of this attempt must never resume its queued messages.
    tx.execute(
        "UPDATE outgoing_queue SET error = ?3 WHERE peer_id = ?1 AND error = ?2",
        params![peer_id, PEER_PURGE_PRE_RPC, PEER_PURGE_INTERRUPTED],
    )?;
    let previous = peer_hold(&tx, peer_id)?;
    let state = match previous.as_deref() {
        Some(PEER_PURGE_PRE_RPC) => PEER_PURGE_INTERRUPTED,
        Some(held) => held,
        None => PEER_PURGE_PRE_RPC,
    };
    tx.execute(
        "INSERT INTO peer_purge_holds (peer_id, state) VALUES (?1, ?2)
         ON CONFLICT(peer_id) DO UPDATE SET state = excluded.state",
        params![peer_id, state],
    )?;
    tx.execute(
        "UPDATE outgoing_queue SET error = ?2 WHERE peer_id = ?1 AND error IS NULL",
        params![peer_id, PEER_PURGE_PRE_RPC],
    )?;
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
pub(crate) fn mark_peer_purge_pending(db: &Db, peer_id: i64) -> Result<(), UiError> {
    crate::chats::with_db(db, |conn| mark_peer_purge_pending_in(conn, peer_id))
}

pub(crate) async fn mark_peer_purge_pending_async(
    db: &Db,
    generation: crate::tg::SlotGenerationGuard,
    peer_id: i64,
) -> Result<(), UiError> {
    let applied = crate::chats::with_db_async(db, move |conn| {
        generation
            .run_if_current(|| mark_peer_purge_pending_in(conn, peer_id))
            .transpose()
    })
    .await?;
    applied.ok_or_else(|| UiError::new("ACCOUNT_GONE", "the account was logged out"))
}

fn confirm_peer_purge_in(conn: &mut rusqlite::Connection, peer_id: i64) -> rusqlite::Result<()> {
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
}

#[cfg(test)]
pub(crate) fn confirm_peer_purge(db: &Db, peer_id: i64) -> Result<(), UiError> {
    crate::chats::with_db(db, |conn| confirm_peer_purge_in(conn, peer_id))
}

pub(crate) async fn confirm_peer_purge_async(
    db: &Db,
    generation: crate::tg::SlotGenerationGuard,
    peer_id: i64,
) -> Result<(), UiError> {
    let applied = crate::chats::with_db_async(db, move |conn| {
        generation
            .run_if_current(|| confirm_peer_purge_in(conn, peer_id))
            .transpose()
    })
    .await?;
    applied.ok_or_else(|| UiError::new("ACCOUNT_GONE", "the account was logged out"))
}

fn clear_peer_purge_pending_in(conn: &mut rusqlite::Connection, peer_id: i64) -> rusqlite::Result<()> {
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
}

#[cfg(test)]
pub(crate) fn clear_peer_purge_pending(db: &Db, peer_id: i64) -> Result<(), UiError> {
    crate::chats::with_db(db, |conn| clear_peer_purge_pending_in(conn, peer_id))
}

pub(crate) async fn clear_peer_purge_pending_async(
    db: &Db,
    generation: crate::tg::SlotGenerationGuard,
    peer_id: i64,
) -> Result<(), UiError> {
    let applied = crate::chats::with_db_async(db, move |conn| {
        generation
            .run_if_current(|| clear_peer_purge_pending_in(conn, peer_id))
            .transpose()
    })
    .await?;
    applied.ok_or_else(|| UiError::new("ACCOUNT_GONE", "the account was logged out"))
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
    let mut live: FxHashSet<i64> = queue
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

pub(crate) async fn finalize_purged_peer(
    tg: &Telegram,
    handles: &Handles,
    peer_id: i64,
    purged: &[(Option<i32>, Vec<i64>)],
) {
    let folder = tg.outbox_folder(handles);
    let mut topics: std::collections::BTreeSet<Option<i32>> = std::collections::BTreeSet::new();
    topics.insert(None);
    let mut ids_to_remove = Vec::new();
    for (topic_id, ids) in purged {
        if !tg.slot_is_current(&handles.slot, handles.generation) {
            return;
        }
        topics.insert(*topic_id);
        ids_to_remove.extend(ids.iter().copied());
    }
    if !ids_to_remove.is_empty() {
        let generation_guard = tg.slot_generation_guard(&handles.slot, handles.generation);
        let removed = tokio::task::spawn_blocking(move || {
            generation_guard.run_if_current(|| discard_files(&folder, &ids_to_remove))
        })
        .await
        .ok()
        .flatten()
        .is_some();
        if !removed {
            return;
        }
    }
    let events: Vec<_> = topics
        .into_iter()
        .map(|topic_id| UiEvent::OutgoingQueue {
            peer_id,
            topic_id,
            messages: Vec::new(),
        })
        .collect();
    if tg.slot_is_current(&handles.slot, handles.generation) {
        handles.ui.send(events);
    }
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
    finalize_purged_peer_sync(tg, handles, peer_id, &purged);
    Ok(count)
}

#[allow(dead_code)]
fn finalize_purged_peer_sync(
    tg: &Telegram,
    handles: &Handles,
    peer_id: i64,
    purged: &[(Option<i32>, Vec<i64>)],
) {
    let folder = tg.outbox_folder(handles);
    let mut topics = std::collections::BTreeSet::new();
    topics.insert(None);
    for (topic_id, ids) in purged {
        if !tg.slot_is_current(&handles.slot, handles.generation) {
            return;
        }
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
    if tg.slot_is_current(&handles.slot, handles.generation) {
        handles.ui.send(events);
    }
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
    db: Db,
    folder: &Path,
    now: SystemTime,
    current: impl Fn() -> bool,
) -> Result<usize, UiError> {
    if !current() || !folder.is_dir() {
        return Ok(0);
    }
    let entries = match std::fs::read_dir(folder) {
        Ok(rd) => rd,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(err) => return Err(err.into()),
    };
    // The folder can stay empty between uploads. Peek before taking the DB
    // lock and keep the first candidate for the same, single directory walk.
    let mut candidates = entries
        .enumerate()
        .take_while(|(index, _)| *index == 0 || *index % 64 != 0 || current())
        .filter_map(|(_, entry)| {
            let entry = entry.ok()?;
            let id = parse_outbox_data_filename(entry.file_name().to_str()?)?;
            Some((entry, id))
        })
        .peekable();
    if candidates.peek().is_none() {
        return Ok(0);
    }
    // Collect EVERY referenced random_id across all queued jobs (including failed ones).
    // Fail closed if any row cannot be parsed so we never delete live attachments.
    let referenced: FxHashSet<u64> = crate::chats::with_db(&db, |conn| {
        let mut stmt = conn.prepare_cached("SELECT random_ids FROM outgoing_queue")?;
        let mut rows = stmt.query([])?;
        let mut ids = FxHashSet::default();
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
    // The staging guard protects this snapshot. Do not keep the account's DB
    // file open for the walk, especially when logout removes it on Windows.
    drop(db);
    if !current() {
        return Ok(0);
    }

    let mut removed = 0usize;
    for (entry, file_id) in candidates {
        if referenced.contains(&file_id) {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.file_type().is_file() {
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
        if !current() {
            break;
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

#[must_use]
struct PendingCopies(Vec<std::path::PathBuf>);

impl PendingCopies {
    fn commit(mut self) {
        self.0.clear();
    }
}

/// Finalize staged attachment ownership on the same blocking worker that
/// commits the corresponding queue row. If the IPC future is cancelled while
/// SQLite is committing, `spawn_blocking` continues; keeping these values in
/// that closure prevents `Drop` from deleting files that became durable.
fn finish_pending_copies<T>(
    result: Result<T, UiError>,
    copies: PendingCopies,
    staging_guard: Option<tokio::sync::OwnedRwLockReadGuard<()>>,
) -> Result<T, UiError> {
    match result {
        Ok(value) => {
            copies.commit();
            drop(staging_guard);
            Ok(value)
        }
        Err(error) => {
            drop(copies);
            drop(staging_guard);
            Err(error)
        }
    }
}

impl Drop for PendingCopies {
    fn drop(&mut self) {
        for path in self.0.drain(..) {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn copy_staged_files(
    folder: &Path,
    slot: &str,
    generation: u64,
    ids: &[i64],
    staged: &[(String, u64)],
    current: impl Fn() -> bool,
) -> Result<PendingCopies, UiError> {
    use std::fs::{self, File, OpenOptions};
    use std::io::Read;
    let ensure_current = || {
        if current() {
            Ok(())
        } else {
            Err(UiError::new("ACCOUNT_GONE", "the account was logged out"))
        }
    };
    if ids.len() != staged.len() {
        return Err(UiError::new("UPLOAD_FAILED", "attachment count mismatch"));
    }
    if staged.is_empty() {
        return Ok(PendingCopies(Vec::new()));
    }
    // Each group was validated separately. The staging namespace is shared
    // by the entire submission, so a reused token would copy the last file twice.
    let mut seen = FxHashSet::with_capacity_and_hasher(staged.len(), Default::default());
    if staged.iter().any(|(token, _)| !seen.insert(token)) {
        return Err(UiError::new("UPLOAD_FAILED", "duplicate staged file token"));
    }
    ensure_current()?;
    match fs::create_dir(folder) {
        Ok(()) => (),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists && folder.is_dir() => (),
        Err(error) => return Err(error.into()),
    }
    let mut owned = PendingCopies(Vec::with_capacity(ids.len()));
    for (&id, (token, expected_size)) in ids.iter().zip(staged) {
        ensure_current()?;
        let mut source = File::open(actions::staging_path_for_generation(slot, token, generation)?)?;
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
        owned.0.push(path);
        // Bound how much work can continue after logout during a large copy.
        let changed = || UiError::new("UPLOAD_FAILED", "a staged file changed during copying");
        let mut remaining = *expected_size;
        while remaining > 0 {
            let chunk = remaining.min(8 * 1024 * 1024);
            if std::io::copy(&mut (&mut source).take(chunk), &mut output)? != chunk {
                return Err(changed());
            }
            remaining -= chunk;
            ensure_current()?;
        }
        if source.metadata()?.len() != *expected_size {
            return Err(changed());
        }
        output.sync_all()?;
    }
    Ok(owned)
}

fn discard_files(folder: &Path, ids: &[i64]) {
    for &id in ids {
        let _ = std::fs::remove_file(outbox_file(folder, id));
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DeliveryStatus {
    Ready,
    Paused,
    Aborted,
}

fn delivery_status(
    conn: &rusqlite::Connection,
    job_id: i64,
    peer_id: i64,
) -> rusqlite::Result<DeliveryStatus> {
    let ready: Option<bool> = conn
        .prepare_cached("SELECT error IS NULL FROM outgoing_queue WHERE id = ?1 AND peer_id = ?2")?
        .query_row(params![job_id, peer_id], |row| row.get(0))
        .optional()?;
    let Some(ready) = ready else {
        return Ok(DeliveryStatus::Aborted);
    };
    if !ready || peer_hold(conn, peer_id)?.is_some() {
        return Ok(DeliveryStatus::Paused);
    }
    Ok(DeliveryStatus::Ready)
}

fn delivery_status_result(status: DeliveryStatus) -> Result<(), UiError> {
    match status {
        DeliveryStatus::Ready => Ok(()),
        DeliveryStatus::Paused => {
            Err(UiError::new("OUTBOX_PAUSED", "outgoing job is on hold"))
        }
        DeliveryStatus::Aborted => {
            Err(UiError::new("OUTBOX_ABORTED", "outgoing job was cancelled"))
        }
    }
}

/// Run the delivery guard off the Tokio worker. The queue row and durable
/// peer hold are read under the same SQLite connection, preserving the
/// decision from delivery status and peer holds without blocking async delivery.
async fn check_delivery_async(db: &Db, job: &Job) -> Result<(), UiError> {
    let id = job.id;
    let peer_id = job.peer_id;
    let status = crate::chats::with_db_async(db, move |conn| {
        delivery_status(conn, id, peer_id)
    })
    .await?;
    delivery_status_result(status)
}

/// Check the entire persisted album before the first upload. A missing or
/// truncated later member must leave the rest available for a manual retry.
async fn check_attachments(folder: &Path, job: &Job) -> Result<(), UiError> {
    let Payload::Files { files, .. } = &job.payload else {
        return Ok(());
    };
    if job.random_ids.len() != files.len() || !(1..=10).contains(&files.len()) {
        return Err(UiError::new("OUTBOX_INVALID", "invalid queued attachment count"));
    }
    let unavailable = || UiError::new("UPLOAD_FAILED", "a queued attachment is missing or changed");
    for (file, &id) in files.iter().zip(&job.random_ids) {
        let metadata = tokio::fs::symlink_metadata(outbox_file(folder, id))
            .await
            .map_err(|_| unavailable())?;
        if !metadata.is_file() || metadata.len() != file.size || file.size == 0 {
            return Err(unavailable());
        }
    }
    Ok(())
}

const VOICE_LIMIT: u64 = 32 * 1024 * 1024;

/// A recording may be truncated or replaced while offline. Bound the read
/// independently of the stat and verify its exact length before transcoding.
async fn read_queued_voice(path: &Path, size: u64) -> Result<Vec<u8>, UiError> {
    use tokio::io::AsyncReadExt;
    let invalid = || UiError::new("OUTBOX_INVALID", "the queued recording is missing or changed");
    if !(1..=VOICE_LIMIT).contains(&size) {
        return Err(invalid());
    }
    let metadata = tokio::fs::symlink_metadata(path).await.map_err(|_| invalid())?;
    if !metadata.is_file() || metadata.len() != size {
        return Err(invalid());
    }
    let file = tokio::fs::File::open(path).await?;
    let mut recording = Vec::with_capacity((size + 1) as usize);
    file.take(size + 1).read_to_end(&mut recording).await?;
    if recording.len() as u64 != size {
        return Err(invalid());
    }
    Ok(recording)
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
    check_delivery_async(&handles.db, job).await?;
    let invalid = || UiError::new("OUTBOX_INVALID", "the queued message is invalid");
    let replay = Replay {
        random_id: *job.random_ids.first().ok_or_else(invalid)?,
        generation: handles.generation,
    };
    check_replay(tg, handles, Some(replay))?;
    match &job.payload {
        Payload::Text { body, silent, link_preview } => {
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
                    link_preview.clone(),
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
                    None,
                )
                .await?,
            ])
        }
        Payload::Files { caption, files } => {
            check_attachments(folder, job).await?;
            check_replay(tg, handles, Some(replay))?;
            if let [file] = files.as_slice() {
                let path = outbox_file(folder, replay.random_id);
                let file_data = actions::OutgoingFile {
                    peer_id: job.peer_id,
                    name: file.name.clone(),
                    caption: caption.clone(),
                    reply_to: job.reply_to,
                    topic_id: job.topic_id,
                    as_photo: file.as_photo,
                    spoiler: file.spoiler,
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
                        spoiler: file.spoiler,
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
            let recording = read_queued_voice(&path, *size).await?;
            Ok(vec![
                actions::send_voice_with_replay(
                    tg,
                    &handles.slot,
                    job.peer_id,
                    job.reply_to,
                    recording.into(),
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
    lightweight_streak: Mutex<HashMap<Account, u8>>,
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

    async fn claim(
        &self,
        handles: &Handles,
        only: Option<i64>,
    ) -> Result<Option<(Job, Lease<'_>)>, UiError> {
        let account = (handles.slot.clone(), handles.generation);
        let blocked = self.blocked_peers(&handles.slot, handles.generation);
        {
            let active = self.active.lock().map_err(UiError::internal)?;
            if active.contains_key(&account) {
                return Ok(None);
            }
        }
        let prefer_oldest_fifo = self
            .lightweight_streak
            .lock()
            .ok()
            .and_then(|m| m.get(&account).copied())
            .unwrap_or(0)
            >= MAX_LIGHTWEIGHT_STREAK;
        let job = next_ready_with_fairness_async(
            &handles.db,
            now(),
            blocked,
            prefer_oldest_fifo,
        )
        .await?;
        let Some(job) = job.filter(|job| {
            only.is_none_or(|id| job.id == id)
                && !self.is_suppressed(&handles.slot, handles.generation, job.peer_id)
        }) else {
            return Ok(None);
        };
        // Several slot workers can race after the asynchronous DB read. Only
        // one may mark the account active; the other drops its duplicate claim.
        let mut active = self.active.lock().map_err(UiError::internal)?;
        if active.contains_key(&account)
            || self.is_suppressed(&handles.slot, handles.generation, job.peer_id)
        {
            return Ok(None);
        }
        if let Ok(mut streaks) = self.lightweight_streak.lock() {
            if job.delivery_class() == 0 && !prefer_oldest_fifo {
                let count = streaks.entry(account.clone()).or_insert(0);
                *count = count.saturating_add(1);
            } else {
                streaks.insert(account.clone(), 0);
            }
        }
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
    let Some((job, lease)) = queue.claim(handles, only).await? else {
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
    if delivery.as_ref().is_err_and(|err| matches!(err.code.as_str(), "NETWORK" | "TIMEOUT")) {
        tg.net.proxy_health.reset();
    }
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return Ok(None);
    }
    let generation_guard = tg.slot_generation_guard(&handles.slot, handles.generation);
    let rows = {
        let db = handles.db.clone();
        let folder = folder.clone();
        let job_bg = job.clone();
        tokio::task::spawn_blocking(move || {
            generation_guard.run_if_current(|| {
                settle_delivery(&db, &folder, &job_bg, delivery, now())
            })
        })
        .await
        .map_err(UiError::internal)?
    };
    let Some(rows) = rows else {
        return Ok(None);
    };
    // Release the sending flag before notifying the UI, but serialize this
    // notification with purge notifications for the same peer.
    drop(lease);
    if _peer_guard.is_some() {
        // The initiating pane can disappear before its IPC receipt arrives.
        // Every mounted pane still needs the confirmed rows and final queue state.
        publish(handles, &job, rows.as_ref().ok().and_then(Option::as_ref).cloned().unwrap_or_default());
    }
    drop(_peer_guard);
    rows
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
            rows.retain(|row| row.id > 0 && row.peer_id == job.peer_id);
            // Each sender caches the echo before awaiting read receipts. During
            // that await a live edit or deletion may already have superseded it.
            if !rows.is_empty() {
                crate::chats::with_db(db, |conn| {
                    rows.retain_mut(|row| {
                        match crate::store::chats::get_message_checked(conn, row.peer_id, row.id) {
                            Ok(Some(current)) if !current.deleted => {
                                *row = current;
                                true
                            }
                            Ok(_) => false,
                            Err(err) => {
                                tracing::warn!("outbox confirmation lookup failed: {err}");
                                false
                            }
                        }
                    });
                    Ok(())
                })?;
            }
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
    tg.ensure_send_current(&handles)?;
    let Some(pid) = peer_id else {
        return Err(UiError::new(
            "PEER_REQUIRED",
            "peer_id is required to issue a staging token",
        ));
    };
    let epoch = queue.peer_epoch_for(&handles.slot, handles.generation, pid);
    Ok(format!("{}:{pid}:{epoch}", handles.generation))
}

fn staged_submission_tokens(submission: &Submission) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut push_files = |files: &[Attachment]| {
        for file in files {
            if !tokens.contains(&file.token) {
                tokens.push(file.token.clone());
            }
        }
    };
    match submission {
        Submission::Files { files, .. } => push_files(files),
        Submission::FileGroups { groups } => {
            for group in groups {
                push_files(&group.files);
            }
        }
        Submission::Voice { token, .. } => tokens.push(token.clone()),
        Submission::Text { .. } | Submission::Rich { .. } => (),
    }
    tokens
}

fn staging_lifecycle_generation(raw: Option<&str>) -> Option<u64> {
    raw?.split_once(':')?.0.parse().ok()
}

async fn cleanup_staged_after_failed_submit<T>(
    result: Result<T, UiError>,
    slot: &str,
    generation: Option<u64>,
    tokens: &[String],
) -> Result<T, UiError> {
    if result.is_err() {
        if let Some(generation) = generation {
            for token in tokens {
                actions::discard_staged_for_generation(slot, token, generation).await;
            }
        }
    }
    result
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
    let staged_tokens = staged_submission_tokens(&submission);
    let lifecycle_generation = staging_lifecycle_generation(staging_generation.as_deref());
    if let Err(error) = ensure_main_window(&window) {
        return cleanup_staged_after_failed_submit(
            Err(error),
            &slot,
            lifecycle_generation,
            &staged_tokens,
        )
        .await;
    }
    let result = submit_outgoing_inner(
        window,
        tg,
        queue,
        slot.clone(),
        peer_id,
        topic_id,
        reply_to,
        submission,
        staging_generation,
    )
    .await;
    cleanup_staged_after_failed_submit(result, &slot, lifecycle_generation, &staged_tokens).await
}

async fn submit_outgoing_inner(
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
    crate::forum::validate_optional_topic(peer_id, topic_id)?;
    let handles = tg.handles_for(&slot).await?;
    tg.ensure_send_current(&handles)?;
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
    let (copies, staging_guard) = if staged.is_empty() {
        (PendingCopies(Vec::new()), None)
    } else {
        let guard = queue.staging_lock(&handles.slot, handles.generation).read_owned().await;
        let app = window.app_handle().clone();
        let generation = handles.generation;
        let folder = tg.outbox_folder(&handles);
        let slot = slot.clone();
        let staged = staged.clone();
        tauri::async_runtime::spawn_blocking(move || {
            // Keep the guard through the copy even if the IPC task is cancelled,
            // then transfer it to the DB commit worker before releasing it.
            let tg = app.state::<Telegram>();
            let current = || tg.slot_is_current(&slot, generation);
            copy_staged_files(&folder, &slot, generation, &staged_ids, &staged, current)
                .map(|copies| (copies, Some(guard)))
        })
        .await
        .map_err(UiError::internal)??
    };
    let ids = {
        let app_bg = window.app_handle().clone();
        let db = handles.db.clone();
        let slot_bg = handles.slot.clone();
        let generation = handles.generation;
        let handles_bg = handles.clone();
        let pending_copies = copies;
        let staging_guard = staging_guard;
        tokio::task::spawn_blocking(move || {
            let result = (|| {
                let queue = app_bg.state::<Queue>();
                let tg = app_bg.state::<Telegram>();
                let epochs = queue.peer_epoch.lock().map_err(UiError::internal)?;
                let current_epoch = epochs
                    .get(&(slot_bg.clone(), generation, peer_id))
                    .copied()
                    .unwrap_or(0);
                if queue.is_suppressed(&slot_bg, generation, peer_id)
                    || current_epoch != initial_epoch
                {
                    Err(UiError::new("CHAT_DELETED", "the chat was deleted or cleared"))
                } else {
                    tg.ensure_send_current(&handles_bg)?;
                    enqueue_batch(&db, peer_id, topic_id, &pending, now())
                }
            })();
            finish_pending_copies(result, pending_copies, staging_guard)
        })
        .await
        .map_err(UiError::internal)?
    };
    let ids = ids?;
    let mut ids = ids.into_iter();
    for (token, _) in &staged {
        actions::discard_staged_for_generation(&slot, token, handles.generation).await;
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
    let sending = {
        let active = queue.active.lock().map_err(UiError::internal)?;
        active
            .get(&(handles.slot.clone(), handles.generation))
            .copied()
    };
    let db = handles.db.clone();
    let jobs = tokio::task::spawn_blocking(move || list(&db, peer_id, topic_id))
        .await
        .map_err(UiError::internal)??;
    Ok(jobs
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
    let app_bg = window.app_handle().clone();
    let handles_bg = handles.clone();
    let job = tokio::task::spawn_blocking(move || -> Result<Option<Job>, UiError> {
        let queue = app_bg.state::<Queue>();
        let tg = app_bg.state::<Telegram>();
        let active = queue.active.lock().map_err(UiError::internal)?;
        if active.get(&(handles_bg.slot.clone(), handles_bg.generation)) == Some(&id) {
            return Err(UiError::new("OUTBOX_SENDING", "Сообщение уже отправляется"));
        }
        let Some(job) = get(&handles_bg.db, id)? else {
            return Ok(None);
        };
        if !tg.slot_is_current(&handles_bg.slot, handles_bg.generation) {
            return Err(UiError::new("ACCOUNT_GONE", "the account was logged out"));
        }
        if cancel {
            cancel_job(&handles_bg.db, id)?;
            // A corrupt record may point at another job’s attachment. The orphan
            // sweep checks all remaining references before unlinking these files.
            if job.error.as_deref() != Some("CORRUPT_ROW")
                && tg.slot_is_current(&handles_bg.slot, handles_bg.generation)
            {
                discard_files(&tg.outbox_folder(&handles_bg), job.staged_ids());
            }
        } else {
            if job.error.as_deref().is_some_and(|e| {
                e.starts_with("CORRUPT_ROW") || e.starts_with("PEER_PURGE_")
            }) {
                return Err(UiError::new(
                    "OUTBOX_NOT_RETRYABLE",
                    "Сообщение нельзя отправить повторно: удалите его из очереди",
                ));
            }
            retry(&handles_bg.db, id, now())?;
        }
        drop(active);
        Ok(Some(job))
    })
    .await
    .map_err(UiError::internal)??;
    let Some(job) = job else {
        return Ok(());
    };
    publish(&handles, &job, Vec::new());
    queue.wake.notify_one();
    Ok(())
}

/// Reserve the pass only when no files are being staged. A corrupt queue row
/// or an unreadable directory must not cause another full scan on every send.
fn claim_orphan_sweep(
    queue: &Queue,
    key: &Account,
    last: &mut HashMap<Account, std::time::Instant>,
) -> Option<tokio::sync::OwnedRwLockWriteGuard<()>> {
    const INTERVAL: Duration = Duration::from_secs(60);
    if last.get(key).is_some_and(|prev| prev.elapsed() < INTERVAL) {
        return None;
    }
    let guard = queue.staging_lock(&key.0, key.1).try_write_owned().ok()?;
    last.insert(key.clone(), std::time::Instant::now());
    Some(guard)
}

pub(crate) async fn work(app: tauri::AppHandle) {
    const MAX_CONCURRENT_SLOTS: usize = 4;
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

    // The startup pass is already requested. Avoid an immediate second tick.
    let period = Duration::from_secs(3);
    let mut tick = tokio::time::interval_at(tokio::time::Instant::now() + period, period);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let notified = queue_ref.wake.notified();
    tokio::pin!(notified);
    notified.as_mut().enable();

    loop {
        // #001: Only scan ready accounts when explicitly requested (startup, wake,
        // or 3s periodic tick) — never immediately re-scan after an empty pass!
        if scan_requested {
            scan_requested = false;
            let mut slots = tg_ref.ready_outbox_slots().await;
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
                let db_bg = handles.db.clone();
                let app_bg = app.clone();
                let slot_bg = handles.slot.clone();
                let gen_bg = handles.generation;
                let res = tokio::task::spawn_blocking(move || {
                    let queue = app_bg.state::<Queue>();
                    reconcile_peer_purge_pending(&db_bg, &queue, &slot_bg, gen_bg)
                })
                .await
                .map_err(UiError::internal)
                .and_then(|r| r);
                match res {
                    Ok(()) => {
                        reconciled.insert(key.clone());
                    }
                    Err(err) => {
                        tracing::warn!(slot = %handles.slot, "outbox purge reconcile failed: {}", err.message);
                    }
                }
            }
            if let Some(guard) = claim_orphan_sweep(queue_ref, &key, &mut last_orphan_sweep) {
                // Move both the DB snapshot and filesystem walk off the async
                // sender. The staging guard stays with the worker until it exits.
                let db = handles.db.clone();
                let folder = tg_ref.outbox_folder(&handles);
                let worker_app = app.clone();
                tokio::task::spawn_blocking(move || {
                    let _guard = guard;
                    let tg = worker_app.state::<Telegram>();
                    let current = || tg.slot_is_current(&key.0, key.1);
                    if let Err(err) = reconcile_orphan_outbox_files(db, &folder, SystemTime::now(), current) {
                        tracing::warn!(slot = %key.0, "outbox orphan cleanup failed: {}", err.message);
                    }
                });
            }
            running.push(Box::pin(async move {
                let progressed = matches!(process(tg_ref, queue_ref, &handles, None).await, Ok(Some(_)));
                (handles.slot, progressed)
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

    #[test]
    fn preview_choices_survive_queue_serialization_and_legacy_rows_still_load() {
        let legacy: Payload = serde_json::from_str(r#"{"kind":"text","body":"old","silent":false}"#).unwrap();
        assert!(matches!(legacy, Payload::Text { link_preview: None, .. }));
        let payload = Payload::Text { body: "https://example.com".into(), silent: true,
            link_preview: Some(crate::link_preview::LinkPreviewOptions {
                url: "https://example.com".into(), disabled: true, above_text: true, media_size: "small".into(),
            }) };
        let restored: Payload = serde_json::from_str(&serde_json::to_string(&payload).unwrap()).unwrap();
        let Payload::Text { link_preview: Some(options), .. } = restored else { panic!("lost preview choices") };
        assert!(options.disabled && options.above_text);
        assert_eq!(options.media_size, "small");
    }

    #[test]
    fn delivery_timeout_reserves_more_time_for_files_and_voice() {
        let rich = Payload::Rich { markdown: "**hi**".into() };
        let files = Payload::Files {
            caption: "hi".into(),
            files: vec![Attachment {
                token: "test".into(),
                name: "note.txt".into(),
                size: 2,
                as_photo: false,
                video: String::new(),
                spoiler: false,
            }],
        };
        for payload in [text("hi"), rich] {
            assert_eq!(delivery_timeout(&payload), Duration::from_secs(60));
        }
        for payload in [files, Payload::Voice { size: 2 }] {
            assert_eq!(delivery_timeout(&payload), Duration::from_secs(300));
        }
    }

    fn text(body: &str) -> Payload {
        Payload::Text {
            body: body.into(),
            silent: false,
            link_preview: None,
        }
    }

    #[tokio::test]
    async fn failed_submit_cleanup_is_generation_scoped_and_preserves_result() {
        let suffix = format!("{}-{}", std::process::id(), actions::generate_random_id());
        let slot = format!("outbox-cleanup-{suffix}");
        let token = "shared-token";
        let failed_path = actions::staging_path_for_generation(&slot, token, 7).unwrap();
        let older_generation_path = actions::staging_path_for_generation(&slot, token, 6).unwrap();
        let other_token_path =
            actions::staging_path_for_generation(&slot, "other-token", 7).unwrap();
        let other_slot = format!("{slot}-other");
        let other_slot_path = actions::staging_path_for_generation(&other_slot, token, 7).unwrap();

        for path in [&failed_path, &older_generation_path, &other_token_path, &other_slot_path] {
            std::fs::write(path, b"staged upload").unwrap();
        }

        let original_error = UiError::new("QUEUE_DATABASE", "queue database unavailable");
        let result = cleanup_staged_after_failed_submit(
            Err::<(), _>(original_error),
            &slot,
            Some(7),
            &[token.to_owned()],
        )
        .await;

        let error = result.expect_err("failed submission should preserve its error");
        assert_eq!(error.code, "QUEUE_DATABASE");
        assert_eq!(error.message, "queue database unavailable");
        assert!(!failed_path.exists());
        assert!(older_generation_path.exists());
        assert!(other_token_path.exists());
        assert!(other_slot_path.exists());

        let successful_path =
            actions::staging_path_for_generation(&slot, "queued-token", 7).unwrap();
        std::fs::write(&successful_path, b"queued upload").unwrap();
        let result = cleanup_staged_after_failed_submit(
            Ok(()),
            &slot,
            Some(7),
            &["queued-token".into()],
        )
        .await;
        assert!(result.is_ok());
        assert!(
            successful_path.exists(),
            "successful submit keeps its queued source cleanup path intact"
        );

        for path in [older_generation_path, other_token_path, other_slot_path, successful_path] {
            let _ = std::fs::remove_file(path);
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
            actions::generate_random_id()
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
    fn same_session_rejected_purge_retry_does_not_release_an_ambiguous_first_attempt() {
        for legacy in [false, true] {
            let db = crate::store::open(":memory:").unwrap();
            let held = enqueue(&db, 10, None, None, &[22], &text("held"), 10).unwrap();
            let other = enqueue(&db, 20, None, None, &[23], &text("other"), 10).unwrap();
            mark_peer_purge_pending(&db, 10).unwrap();
            if legacy {
                db.lock().unwrap().execute("DELETE FROM peer_purge_holds", []).unwrap();
            }
            // A timeout or a cancelled future left the first outcome unknown.
            // Only the second RPC is known to have been rejected.
            mark_peer_purge_pending(&db, 10).unwrap();
            clear_peer_purge_pending(&db, 10).unwrap();
            assert_eq!(next_ready(&db, 11).unwrap().unwrap().id, other);
            assert_eq!(get(&db, held).unwrap().unwrap().error.as_deref(), Some(PEER_PURGE_INTERRUPTED));
            assert_eq!(retry(&db, held, 11).unwrap_err().code, "OUTBOX_NOT_RETRYABLE");
            // A later successful purge can still finish the cleanup.
            confirm_peer_purge(&db, 10).unwrap();
            remove_for_peer(&db, 10).unwrap();
            assert!(get(&db, held).unwrap().is_none());
        }
    }

    #[tokio::test]
    async fn already_claimed_delivery_rechecks_the_hold_after_waiting_for_the_chat() {
        let db = crate::store::open(":memory:").unwrap();
        let id = enqueue(&db, 10, None, None, &[24], &text("held"), 10).unwrap();
        let claimed = next_ready(&db, 11).unwrap().unwrap();
        // The worker picked the row just before the purge acquired the peer
        // lock. PRE_RPC remains durable after the live guard drops on timeout.
        let queue = Queue::default();
        let guard = queue.suppress_peer("slot", 1, 10);
        mark_peer_purge_pending(&db, 10).unwrap();
        drop(guard);
        assert!(!queue.is_suppressed("slot", 1, 10));
        assert_eq!(check_delivery_async(&db, &claimed).await.unwrap_err().code, "OUTBOX_PAUSED");
        // Check the peer-level hold even if the legacy per-row marker is absent.
        db.lock().unwrap().execute("UPDATE outgoing_queue SET error = NULL WHERE id = ?1", [id]).unwrap();
        assert_eq!(check_delivery_async(&db, &claimed).await.unwrap_err().code, "OUTBOX_PAUSED");
        clear_peer_purge_pending(&db, 10).unwrap();
        check_delivery_async(&db, &claimed).await.unwrap();
        fail(&db, id, "CHAT_WRITE_FORBIDDEN").unwrap();
        assert_eq!(check_delivery_async(&db, &claimed).await.unwrap_err().code, "OUTBOX_PAUSED");
        cancel_job(&db, id).unwrap();
        assert_eq!(check_delivery_async(&db, &claimed).await.unwrap_err().code, "OUTBOX_ABORTED");
    }

    #[test]
    fn retry_is_conditional_on_a_current_terminal_failure_without_a_purge_hold() {
        let db = crate::store::open(":memory:").unwrap();
        let id = enqueue(&db, 10, None, None, &[101], &text("first"), 100).unwrap();
        fail(&db, id, "CHAT_WRITE_FORBIDDEN").unwrap();
        retry(&db, id, 101).unwrap();
        defer(&db, id, 900).unwrap();
        // A delayed second click must not cancel a new server backoff.
        retry(&db, id, 102).unwrap();
        assert!(next_ready(&db, 102).unwrap().is_none());
        assert_eq!(next_ready(&db, 900).unwrap().unwrap().id, id);
        fail(&db, id, "CHAT_WRITE_FORBIDDEN").unwrap();
        mark_peer_purge_pending(&db, 10).unwrap();
        assert_eq!(retry(&db, id, 103).unwrap_err().code, "OUTBOX_NOT_RETRYABLE");
        clear_peer_purge_pending(&db, 10).unwrap();
        assert!(next_ready(&db, 900).unwrap().is_none());
        assert_eq!(get(&db, id).unwrap().unwrap().error.as_deref(), Some("CHAT_WRITE_FORBIDDEN"));
    }

    #[test]
    fn legacy_purge_before_startup_reconciliation_does_not_swallow_a_new_draft() {
        let db = crate::store::open(":memory:").unwrap();
        let id = enqueue(&db, 10, None, None, &[101], &text("legacy"), 100).unwrap();
        fail(&db, id, PEER_PURGE_INTERRUPTED).unwrap();
        let draft = [NewJob { reply_to: None, ids: vec![102], payload: text("draft") }];
        assert_eq!(enqueue_batch(&db, 10, None, &draft, 100).unwrap_err().code, "OUTBOX_NOT_RETRYABLE");
        assert_eq!(list(&db, 10, None).unwrap().len(), 1);
        assert!(enqueue_batch(&db, 20, None, &draft, 100).is_ok());
    }

    #[test]
    fn legacy_purge_cancellation_before_reconcile_keeps_the_chat_on_hold() {
        for state in [PEER_PURGE_PRE_RPC, PEER_PURGE_PENDING, PEER_PURGE_CONFIRMED, PEER_PURGE_INTERRUPTED] {
            let db = crate::store::open(":memory:").unwrap();
            let held = enqueue(&db, 10, None, None, &[1], &text("old"), 10).unwrap();
            let failed = enqueue(&db, 10, Some(2), None, &[2], &text("manual"), 10).unwrap();
            fail(&db, held, state).unwrap();
            fail(&db, failed, "CHAT_WRITE_FORBIDDEN").unwrap();
            // A legacy row can be removed from a visible queue before the worker starts.
            cancel_job(&db, held).unwrap();
            assert!(get(&db, held).unwrap().is_none());
            assert_eq!(retry(&db, failed, 11).unwrap_err().code, "OUTBOX_NOT_RETRYABLE");
            reconcile_peer_purge_pending(&db, &Queue::default(), "slot", 1).unwrap();
            cancel_job(&db, failed).unwrap();
            let batch = [NewJob { reply_to: None, ids: vec![3], payload: text("draft") }];
            assert!(enqueue_batch(&db, 10, None, &batch, 12).is_err());
            assert!(enqueue_batch(&db, 20, None, &batch, 12).is_ok());
            remove_for_peer(&db, 10).unwrap();
            assert!(enqueue_batch(&db, 10, None, &batch, 12).is_ok());
        }
    }

    #[test]
    fn legacy_purge_is_visible_on_other_topics_before_reconcile() {
        let db = crate::store::open(":memory:").unwrap();
        let held = enqueue(&db, 10, Some(3), None, &[1], &text("old"), 10).unwrap();
        let failed = enqueue(&db, 10, Some(4), None, &[2], &text("manual"), 10).unwrap();
        fail(&db, held, PEER_PURGE_INTERRUPTED).unwrap();
        fail(&db, failed, "CHAT_WRITE_FORBIDDEN").unwrap();
        let jobs = list(&db, 10, Some(4)).unwrap();
        assert_eq!(jobs[0].error.as_deref(), Some(PEER_PURGE_INTERRUPTED));
        assert_eq!(get(&db, failed).unwrap().unwrap().error.as_deref(), Some("CHAT_WRITE_FORBIDDEN"));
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
    fn outbox_restarted_purge_blocks_new_submissions_and_reports_held_failures() {
        let db = crate::store::open(":memory:").unwrap();
        let old = enqueue(&db, 10, None, None, &[111], &text("old"), 100).unwrap();
        fail(&db, old, "CHAT_WRITE_FORBIDDEN").unwrap();
        mark_peer_purge_pending(&db, 10).unwrap();
        reconcile_peer_purge_pending(&db, &Queue::default(), "slot", 2).unwrap();
        let pending = [NewJob { reply_to: None, ids: vec![112], payload: text("draft") }];
        assert_eq!(enqueue_batch(&db, 10, None, &pending, 101).unwrap_err().code, "OUTBOX_NOT_RETRYABLE");
        let listed = list(&db, 10, None).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].error.as_deref(), Some(PEER_PURGE_INTERRUPTED));
        assert_eq!(get(&db, old).unwrap().unwrap().error.as_deref(), Some("CHAT_WRITE_FORBIDDEN"));
        cancel_job(&db, old).unwrap();
        assert!(enqueue_batch(&db, 10, None, &pending, 103).is_err());
        assert!(enqueue_batch(&db, 20, None, &pending, 103).is_ok());
        assert_eq!(next_ready(&db, 104).unwrap().unwrap().peer_id, 20);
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

    #[tokio::test]
    async fn queued_voice_rechecks_file_type_size_and_exact_bytes() {
        let folder = std::env::temp_dir().join(format!("project-alpha-voice-{}", rand::random::<u64>()));
        std::fs::create_dir(&folder).unwrap();
        let path = outbox_file(&folder, 12);
        assert!(read_queued_voice(&path, 4).await.is_err());
        assert!(read_queued_voice(&folder, 4).await.is_err());
        std::fs::write(&path, b"test").unwrap();
        for size in [0, 3, 5, VOICE_LIMIT + 1] {
            assert_eq!(read_queued_voice(&path, size).await.unwrap_err().code, "OUTBOX_INVALID");
        }
        assert_eq!(read_queued_voice(&path, 4).await.unwrap(), b"test");
        std::fs::remove_file(path).unwrap();
        std::fs::remove_dir(folder).unwrap();
    }

    #[tokio::test]
    async fn replay_checks_the_entire_album_before_upload_and_preserves_the_rest_on_failure() {
        let db = crate::store::open(":memory:").unwrap();
        let folder = std::env::temp_dir().join(format!(
            "project-alpha-replay-{}-{}", std::process::id(), rand::random::<u64>(),
        ));
        std::fs::create_dir(&folder).unwrap();
        let files = ["a", "b"].map(|token| Attachment {
            token: token.into(), name: format!("{token}.jpg"), size: 4,
            as_photo: true, video: String::new(), spoiler: false,
        });
        let payload = Payload::Files { caption: String::new(), files: files.into() };
        let id = enqueue(&db, 10, None, None, &[11, 12], &payload, 100).unwrap();
        let job = next_ready(&db, 100).unwrap().unwrap();
        let first = outbox_file(&folder, 11);
        let second = outbox_file(&folder, 12);
        std::fs::write(&first, b"keep").unwrap();
        let missing = check_attachments(&folder, &job).await.unwrap_err();
        std::fs::write(&second, b"cut").unwrap();
        let truncated = check_attachments(&folder, &job).await;
        std::fs::write(&second, b"kept").unwrap();
        check_attachments(&folder, &job).await.unwrap();
        settle_delivery(&db, &folder, &job, Err(missing), 101).unwrap();
        assert_eq!(std::fs::read(&first).unwrap(), b"keep");
        assert_eq!(std::fs::read(&second).unwrap(), b"kept");
        discard_files(&folder, &job.random_ids);
        std::fs::remove_dir(folder).unwrap();
        assert_eq!(get(&db, id).unwrap().unwrap().error.as_deref(), Some("UPLOAD_FAILED"));
        assert!(truncated.is_err());
        retry(&db, id, 102).unwrap();
        assert_eq!(next_ready(&db, 102).unwrap().unwrap().random_ids, [11, 12]);
    }

    #[tokio::test]
    async fn retiring_account_does_not_stage_more_files_or_recreate_the_folder() {
        let slot = format!("retire-{}-{}", std::process::id(), rand::random::<u64>());
        let folder = std::env::temp_dir().join(format!("project_alpha-test-{slot}"));
        let staged = [("a".to_owned(), 1), ("b".to_owned(), 1)];
        for (token, _) in &staged {
            actions::stage_chunk(&slot, token, b"s", 0).unwrap();
        }
        let ids = [101, 102];
        let stale = copy_staged_files(&folder, &slot, 0, &ids, &staged, || false).err();
        let recreated = folder.exists();
        let interrupted = copy_staged_files(&folder, &slot, 0, &ids, &staged, || {
            !outbox_file(&folder, ids[0]).exists()
        }).err();
        for (token, _) in &staged {
            actions::discard_staged(&slot, token).await;
        }
        std::fs::remove_dir(&folder).unwrap();
        assert!(!recreated);
        assert_eq!(stale.unwrap().code, "ACCOUNT_GONE");
        assert_eq!(interrupted.unwrap().code, "ACCOUNT_GONE");
    }

    #[tokio::test]
    async fn staged_attachment_bytes_survive_reopen_and_partial_copy_is_rolled_back() {
        let slot = format!(
            "outbox-{}-{}",
            std::process::id(),
            actions::generate_random_id().unsigned_abs()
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
                0,
                &random_ids,
                &[staged[0].clone(), ("b".into(), 9)],
                || true,
            )
            .is_err()
        );
        assert!(!outbox_file(&folder, 101).exists());
        let copies = copy_staged_files(&folder, &slot, 0, &random_ids, &staged, || true).unwrap();
        for (token, _) in &staged {
            actions::discard_staged(&slot, token).await;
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
                    spoiler: false,
                })
                .collect(),
        }
        .prepare()
        .unwrap()
        .0;
        let id = enqueue(&db, 51, None, Some(4), &random_ids, &payload, 100).unwrap();
        copies.commit();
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
        assert_eq!(retry_delay(&UiError::new("NOT_AUTHORIZED", "re-auth required"), 0), None);
    }

    #[test]
    fn outbox_ack_uses_current_text_and_drops_deleted_or_pending_echoes() {
        let db = crate::store::open(":memory:").unwrap();
        let peer = -1000000000007;
        enqueue(&db, peer, Some(9), None, &[181], &text("pending"), 100).unwrap();
        let job = next_ready(&db, 101).unwrap().unwrap();
        let mut rows = Vec::new();
        for id in [1, 2, 3, -4] {
            let mut row = actions::accepted_pending_row(peer, 181, "original".into(), None);
            row.id = id;
            rows.push(row);
        }
        {
            let mut conn = db.lock().unwrap();
            cache::save_messages(&mut conn, &rows[..3]).unwrap();
            let mut edited = rows[0].clone();
            edited.text = "edited".into();
            edited.edited = true;
            edited.edit_date = Some(300);
            cache::save_messages_live_inner(&conn, &[edited]).unwrap();
            cache::delete_messages(&mut conn, false, Some(peer), &[2]).unwrap();
            cache::delete_messages(&mut conn, true, Some(peer), &[3]).unwrap();
        }
        let confirmed = settle_delivery(&db, Path::new(""), &job, Ok(rows), 101).unwrap().unwrap();
        assert_eq!(confirmed.len(), 1);
        assert_eq!(confirmed[0].id, 1);
        assert_eq!(confirmed[0].text, "edited");
        assert!(get(&db, job.id).unwrap().is_none());
        assert!(cache::get_message(&db.lock().unwrap(), peer, 3).unwrap().deleted);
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
        assert_eq!(purged, vec![(Some(9), Vec::new())]);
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
            actions::generate_random_id().unsigned_abs()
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
    fn v44_migration_keeps_general_topic_fifo_and_other_ready_topics() {
        let path = std::env::temp_dir().join(format!(
            "project-alpha-outbox-v44-{}-{}.db",
            std::process::id(),
            rand::random::<u64>(),
        ));
        let db = crate::store::open(&path).unwrap();
        db.lock().unwrap().execute_batch(
            "DROP INDEX IF EXISTS outgoing_queue_heads;
             DROP INDEX IF EXISTS outgoing_queue_holds;
             DROP TABLE local_channel_unread;
             PRAGMA user_version = 44;",
        ).unwrap();
        let push = |id, topic, at| enqueue(&db, 10, topic, None, &[id], &text("test"), at).unwrap();
        let delayed = push(11, None, 200);
        let general = push(12, Some(GENERAL_TOPIC), 100);
        let failed = push(13, Some(42), 100);
        let ready = push(14, Some(42), 100);
        db.lock().unwrap().execute(
            "UPDATE outgoing_queue SET error = 'FAILED' WHERE id = ?1", [failed],
        ).unwrap();
        drop(db);

        let db = crate::store::open(&path).unwrap();
        let indexes: i32 = db.lock().unwrap().query_row(
            "SELECT count(*) FROM sqlite_master WHERE type = 'index'
             AND name IN ('outgoing_queue_heads', 'outgoing_queue_holds')",
            [], |row| row.get(0),
        ).unwrap();
        assert_eq!(indexes, 2);
        assert_eq!(get(&db, failed).unwrap().unwrap().error.as_deref(), Some("FAILED"));
        let choose = |now| next_ready_with_fairness(&db, now, &[], true).unwrap().map(|job| job.id);
        assert_eq!(choose(100), Some(ready));
        assert_eq!(choose(200), Some(delayed));
        cancel_job(&db, delayed).unwrap();
        assert_eq!(choose(100), Some(general));
        drop(db);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn fairness_selects_oldest_ready_upload_without_bypassing_blocked_peers() {
        let db = crate::store::open(":memory:").unwrap();
        let upload = enqueue(&db, 10, None, None, &[101], &Payload::Voice { size: 12 }, 100).unwrap();
        let light = enqueue(&db, 20, None, None, &[102], &text("fast"), 100).unwrap();
        let choose = |blocked: &[i64], fifo| next_ready_with_fairness(&db, 100, blocked, fifo)
            .unwrap().map(|job| job.id);
        assert_eq!(choose(&[], false), Some(light));
        assert_eq!(choose(&[], true), Some(upload));
        assert_eq!(choose(&[10], true), Some(light));
        assert_eq!(choose(&[10, 20], true), None);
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
    fn orphan_sweep_defers_failed_retries_and_skips_active_staging() {
        let db = crate::store::open(":memory:").unwrap();
        let folder = std::env::temp_dir().join(format!("outbox-test-{}", rand::random::<u64>()));
        std::fs::create_dir(&folder).unwrap();
        let job = enqueue(&db, 12, None, None, &[33], &Payload::Voice { size: 4 }, 100).unwrap();
        let attachment = outbox_file(&folder, 33);
        db.lock().unwrap().execute(
            "UPDATE outgoing_queue SET random_ids = '{' WHERE id = ?1", [job],
        ).unwrap();
        // Malformed IDs must only be read when there is an attachment to check.
        let stray = folder.join("unrelated.data");
        std::fs::write(&stray, b"keep").unwrap();
        let skipped = reconcile_orphan_outbox_files(db.clone(), &folder, SystemTime::now(), || true);
        assert_eq!(skipped.unwrap(), 0);
        std::fs::remove_file(stray).unwrap();
        std::fs::write(&attachment, b"live").unwrap();
        let queue = Queue::default();
        let key = ("slot".to_owned(), 7);
        let mut last = HashMap::new();
        let read = queue.staging_lock(&key.0, key.1).try_read_owned().unwrap();
        assert!(claim_orphan_sweep(&queue, &key, &mut last).is_none());
        assert!(last.is_empty());
        drop(read);
        let mut attempts = 0;
        for _ in 0..100 {
            if let Some(_guard) = claim_orphan_sweep(&queue, &key, &mut last) {
                attempts += 1;
                assert!(reconcile_orphan_outbox_files(
                    db.clone(), &folder, SystemTime::now() + 2 * ORPHAN_GRACE, || true,
                ).is_err());
            }
        }
        assert!(claim_orphan_sweep(&queue, &(key.0.clone(), 8), &mut last).is_some());
        // Simulate a repaired row on the next pass. Even overdue attachments
        // with a scheduled retry must survive, while true orphans go away.
        db.lock().unwrap().execute(
            "UPDATE outgoing_queue SET random_ids = '[33]', next_try = ?1 WHERE id = ?2",
            params![now() + 3600, job],
        ).unwrap();
        let orphan = outbox_file(&folder, 34);
        std::fs::write(&orphan, b"gone").unwrap();
        last.insert(key.clone(), std::time::Instant::now() - Duration::from_secs(61));
        let _guard = claim_orphan_sweep(&queue, &key, &mut last).unwrap();
        let removed = reconcile_orphan_outbox_files(
            db.clone(), &folder, SystemTime::now() + 2 * ORPHAN_GRACE, || true,
        ).unwrap();
        assert_eq!(removed, 1);
        assert!(!orphan.exists());
        assert!(get(&db, job).unwrap().is_some());
        let content = std::fs::read(&attachment).unwrap();
        std::fs::remove_file(attachment).unwrap();
        std::fs::remove_dir(folder).unwrap();
        assert_eq!(content, b"live");
        assert_eq!(attempts, 1);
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
        let removed_fresh = reconcile_orphan_outbox_files(db.clone(), &folder, SystemTime::now(), || true).unwrap();
        assert_eq!(removed_fresh, 0);
        assert!(orphan.exists());

        // Old orphan (now = +120s) is removed; referenced failed job & stray survive.
        let future = SystemTime::now() + Duration::from_secs(120);
        let first_check = std::cell::Cell::new(true);
        let stale = reconcile_orphan_outbox_files(db.clone(), &folder, future, || {
            if first_check.replace(false) {
                true
            } else {
                assert_eq!(Arc::strong_count(&db), 1);
                false
            }
        }).unwrap();
        assert_eq!(stale, 0, "a logout during the walk retires the worker");
        assert!(orphan.exists());
        let removed_old = reconcile_orphan_outbox_files(db.clone(), &folder, future, || true).unwrap();
        assert_eq!(removed_old, 1);
        assert!(!orphan.exists());
        assert!(outbox_file(&folder, neg_id).exists());
        assert!(stray.exists());

        drop(db);
        let _ = std::fs::remove_dir_all(&folder);
    }

    #[test]
    fn outbox_album_attachments_preserve_per_item_spoilers_and_default_legacy_rows() {
        let original = vec![
            Attachment {
                token: "first".into(),
                name: "1.jpg".into(),
                size: 10,
                as_photo: true,
                video: String::new(),
                spoiler: true,
            },
            Attachment {
                token: "second".into(),
                name: "2.jpg".into(),
                size: 20,
                as_photo: true,
                video: String::new(),
                spoiler: false,
            },
            Attachment {
                token: "third".into(),
                name: "3.jpg".into(),
                size: 30,
                as_photo: true,
                video: String::new(),
                spoiler: true,
            },
        ];
        let json = serde_json::to_string(&original).unwrap();
        let restored: Vec<Attachment> = serde_json::from_str(&json).unwrap();
        let items: Vec<actions::AlbumItem> = restored
            .iter()
            .map(|file| actions::AlbumItem {
                token: file.token.clone(),
                as_photo: file.as_photo,
                video: file.video.clone(),
                spoiler: file.spoiler,
            })
            .collect();
        assert_eq!(
            items.iter().map(|item| item.spoiler).collect::<Vec<_>>(),
            vec![true, false, true]
        );

        let legacy: Attachment = serde_json::from_str(
            r#"{"token":"legacy","name":"old.jpg","size":4,"asPhoto":true,"video":""}"#,
        )
        .unwrap();
        assert!(!legacy.spoiler);
    }

    #[test]
    fn malformed_random_id_sets_are_isolated_before_delivery() {
        let db = crate::store::open(":memory:").unwrap();
        let file = |token: &str| Attachment {
            token: token.to_owned(), name: "x".into(), size: 1,
            as_photo: false, video: String::new(), spoiler: false,
        };
        let album = Payload::Files { caption: String::new(), files: vec![file("a"), file("b")] };
        let voice = Payload::Voice { size: 2 };
        let mut bad = Vec::new();
        for (ids, payload) in [
            (vec![], &voice), (vec![0], &voice), (vec![42, 43], &voice),
            (vec![51], &album), (vec![52, 52], &album),
        ] {
            bad.push(enqueue(&db, 10, None, None, &ids, payload, 100).unwrap());
        }
        let good = enqueue(&db, 10, None, None, &[-10], &voice, 100).unwrap();
        assert_eq!(next_ready(&db, 100).unwrap().unwrap().id, good);
        for id in bad {
            let row = get(&db, id).unwrap().unwrap();
            assert_eq!(row.error.as_deref(), Some("CORRUPT_ROW"));
            cancel_job(&db, id).unwrap();
        }
        assert_eq!(list(&db, 10, None).unwrap().len(), 1);
    }

    #[tokio::test]
    async fn duplicate_staging_token_across_file_groups_cannot_copy_the_wrong_file_twice() {
        let slot = format!("outbox-{}-{}", std::process::id(), rand::random::<u64>());
        let folder = std::env::temp_dir().join(format!("project-alpha-test-{slot}"));
        actions::stage_chunk(&slot, "shared", b"first", 0).unwrap();
        actions::stage_chunk(&slot, "shared", b"other", 0).unwrap();
        let staged = [("shared".into(), 5), ("shared".into(), 5)];
        let result = copy_staged_files(&folder, &slot, 0, &[1, 2], &staged, || true);
        let code = result.err().map(|error| error.code);
        assert!(!outbox_file(&folder, 1).exists());
        assert!(!outbox_file(&folder, 2).exists());
        assert_eq!(std::fs::read(actions::staging_path(&slot, "shared").unwrap()).unwrap(), b"other");
        actions::discard_staged(&slot, "shared").await;
        let _ = std::fs::remove_dir(folder);
        assert_eq!(code.as_deref(), Some("UPLOAD_FAILED"));
    }

    #[test]
    fn corrupt_jobs_remain_visible_and_cancellable_before_and_after_isolation() {
        let db = crate::store::open(":memory:").unwrap();
        let bad = enqueue(&db, 10, None, None, &[919], &Payload::Voice { size: 1 }, 100).unwrap();
        let good = enqueue(&db, 10, None, None, &[920], &text("ok"), 100).unwrap();
        db.lock().unwrap().execute(
            "UPDATE outgoing_queue SET payload = '{' WHERE id = ?1", [bad],
        ).unwrap();

        assert_eq!(list(&db, 10, None).unwrap().len(), 2);
        assert_eq!(next_ready(&db, 100).unwrap().unwrap().id, good);
        let jobs = list(&db, 10, None).unwrap();
        assert_eq!(jobs.len(), 2);
        assert!(jobs[0].error.as_deref().unwrap().starts_with("CORRUPT_ROW"));
        assert!(jobs[1].error.is_none());
        let job = get(&db, bad).unwrap().unwrap();
        assert!(job.error.as_deref().unwrap().starts_with("CORRUPT_ROW"));
        assert_eq!(job.staged_ids(), &[919]);
        cancel_job(&db, bad).unwrap();
        assert!(get(&db, bad).unwrap().is_none());
        assert_eq!(next_ready(&db, 100).unwrap().unwrap().id, good);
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

    #[test]
    fn uncommitted_pending_copies_are_removed_on_drop_and_kept_on_commit() {
        let dir = std::env::temp_dir().join(format!("alpha-outbox-pending-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let rolled_back = dir.join("101.bin");
        let committed = dir.join("202.bin");
        std::fs::write(&rolled_back, b"rollback").unwrap();
        std::fs::write(&committed, b"commit").unwrap();

        {
            let _guard = PendingCopies(vec![rolled_back.clone()]);
        }
        assert!(!rolled_back.exists(), "uncommitted copy must be deleted on drop");

        {
            let guard = PendingCopies(vec![committed.clone()]);
            guard.commit();
        }
        assert!(committed.exists(), "committed copy must remain after commit");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn pending_copy_ownership_survives_cancellation_of_blocking_join() {
        let dir = std::env::temp_dir()
            .join(format!("alpha-outbox-cancel-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let copied = dir.join("attachment.bin");
        std::fs::write(&copied, b"queued attachment").unwrap();

        let copies = PendingCopies(vec![copied.clone()]);
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        let task = tokio::task::spawn_blocking(move || {
            started_tx.send(()).unwrap();
            release_rx.recv().unwrap();
            let result = finish_pending_copies(Ok::<_, UiError>(()), copies, None);
            done_tx.send(()).unwrap();
            result
        });

        started_rx.await.unwrap();
        // Aborting the async join does not stop a blocking closure that has
        // already started; it must own and commit the files itself.
        task.abort();
        release_tx.send(()).unwrap();
        done_rx.await.unwrap();

        assert!(
            copied.exists(),
            "a cancelled IPC waiter must not remove committed files"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
