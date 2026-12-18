//! Activity reflects only what this account can already display from its local cache.
//! This path does not create a client, fetch history, refresh the block list or mark messages read.

mod filters;
pub use filters::ActivityFilters;

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use grammers_session::types::PeerId;
use rusqlite::{Connection, params};
use serde::Serialize;

use crate::error::UiError;
use crate::store::chats::{CHANNEL_ID_CEILING, dialog_is_removed_checked};
use crate::tg::Telegram;
use crate::updates::UiSink;

#[derive(Debug, PartialEq, Eq, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ChatActivityDay {
    pub date: String,
    pub count: u32,
    pub message_id: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub topic_id: Option<i32>,
}

#[derive(Default, PartialEq, Eq)]
struct Visibility {
    blocked: Vec<i64>,
    revision: Option<u64>,
    hide_replies: bool,
}

fn visibility(tg: &Telegram, ui: &UiSink) -> Result<Visibility, UiError> {
    let settings = tg.settings.snapshot();
    if settings.streamer_mode || !tg.settings.profile_media_allowed() {
        return Err(UiError::new(
            "ACTIVITY_UNAVAILABLE",
            "history is unavailable",
        ));
    }
    if !settings.hide_blocked_messages {
        return Ok(Visibility::default());
    }
    let list = ui.block_list.snapshot();
    if !list.ready {
        return Err(UiError::new(
            "BLOCK_LIST_NOT_READY",
            "block list is unavailable",
        ));
    }
    Ok(Visibility {
        blocked: list.peers,
        revision: Some(list.revision),
        hide_replies: settings.hide_blocked_replies,
    })
}

pub(crate) async fn load(
    tg: &Telegram,
    slot: &str,
    peer_id: i64,
    filters: Option<ActivityFilters>,
) -> Result<Vec<ChatActivityDay>, UiError> {
    if PeerId::from_bot_api_dialog_id(peer_id).is_none() {
        return Err(UiError::new("INVALID_PEER", "invalid dialog"));
    }
    let (generation, db, ui) = tg.active_history_context(slot).await?;
    let filter = visibility(tg, &ui)?;
    let read_db = Arc::clone(&db);
    let (days, filter) = tokio::task::spawn_blocking(move || {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs() as i64;
        let matcher = filters.map(ActivityFilters::compile).transpose()?;
        let days = read_db.with_read(|conn| {
            let days = match &matcher {
                Some(rules) => query_filtered(conn, peer_id, now, &filter, rules)?,
                None => query(conn, peer_id, now, &filter)?,
            };
            Ok(days)
        })?;
        // Check removal in a fresh snapshot after the potentially long scan.
        // Otherwise the read transaction would keep seeing the old dialog row.
        let removed = !days.is_empty()
            && read_db.with_read(|conn| dialog_is_removed_checked(conn, peer_id))?;
        Ok::<_, UiError>((if removed { Vec::new() } else { days }, filter))
    })
    .await
    .map_err(UiError::internal)??;

    // A queued read can outlive a switch, a logout or a change in privacy settings.
    let (current, active_db, active_ui) = tg.active_history_context(slot).await?;
    if current != generation
        || !Arc::ptr_eq(&db, &active_db)
        || visibility(tg, &active_ui)? != filter
    {
        return Err(UiError::new(
            "ACTIVITY_UNAVAILABLE",
            "history visibility changed",
        ));
    }
    Ok(days)
}

// The live per-peer index already exists, including in migrated databases. The
// coarse UTC prefilter avoids converting old rows. The precise 365-day window
// uses calendar arithmetic *after* localtime, including 23/25-hour days. Match
// BlockList::hides for missing DM senders, outgoing messages and quoted replies.
// A day can contain multiple topics. Look up only the selected visible anchor
// by its full primary key, once per day, in the same SQLite snapshot.
macro_rules! live_rows {
    () => {
        "
    FROM messages AS m INDEXED BY messages_live_by_peer
    WHERE m.peer_id = ?1 AND m.deleted = 0 AND m.id > 0 AND m.ephemeral = 0
      AND m.date BETWEEN ?2 - 366 * 86400 AND ?2
      AND NOT EXISTS (SELECT 1 FROM message_tombstones AS t
                      WHERE t.peer_id = ?1 AND t.message_id = m.id)
      AND (?1 <= ?3 OR NOT EXISTS (SELECT 1 FROM message_tombstones AS t
                                    WHERE t.peer_id = 0 AND t.message_id = m.id))
      AND (?4 = '[]' OR m.outgoing <> 0 OR (
          COALESCE(m.sender_id, CASE WHEN ?1 > 0 THEN ?1 ELSE 0 END) NOT IN (SELECT id FROM blocked)
          AND (?5 = 0 OR m.reply_to_id IS NULL OR NOT EXISTS (
              SELECT 1 FROM messages AS q
              WHERE q.peer_id = ?1 AND q.id = m.reply_to_id AND q.outgoing = 0
                AND q.sender_id IN (SELECT id FROM blocked)
          ))
      ))"
    };
}

const DAYS_SQL: &str = concat!(
    "
    WITH blocked(id) AS MATERIALIZED (SELECT value FROM json_each(?4)),
    days(day, total, message_id) AS (
    SELECT date(m.date, 'unixepoch', 'localtime') AS day, COUNT(*), MIN(m.id)",
    live_rows!(),
    "
    GROUP BY day
    HAVING day >= date(?2, 'unixepoch', 'localtime', '-364 days')
    )
    SELECT d.day, d.total, d.message_id, anchor.topic_id
    FROM days AS d JOIN messages AS anchor
      ON anchor.peer_id = ?1 AND anchor.id = d.message_id
    ORDER BY d.day"
);

const FILTERED_SQL: &str = concat!(
    "
    WITH blocked(id) AS MATERIALIZED (SELECT value FROM json_each(?4))
    SELECT date(m.date, 'unixepoch', 'localtime') AS day, m.id, m.topic_id, m.outgoing, m.text",
    live_rows!(),
    "
      AND day >= date(?2, 'unixepoch', 'localtime', '-364 days')"
);

fn confirmed_topic(peer_id: i64, topic_id: Option<i64>) -> Option<i32> {
    let id = i32::try_from(topic_id?).ok()?;
    crate::forum::validate_topic(peer_id, id).ok()?;
    Some(id)
}

fn query(
    conn: &Connection,
    peer_id: i64,
    now: i64,
    filter: &Visibility,
) -> rusqlite::Result<Vec<ChatActivityDay>> {
    if dialog_is_removed_checked(conn, peer_id)? {
        return Ok(Vec::new());
    }
    let blocked = serde_json::to_string(&filter.blocked)
        .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
    conn.prepare_cached(DAYS_SQL)?
        .query_map(
            params![
                peer_id,
                now,
                CHANNEL_ID_CEILING,
                blocked,
                filter.hide_replies
            ],
            |row| {
                Ok(ChatActivityDay {
                    date: row.get(0)?,
                    count: row.get(1)?,
                    message_id: row.get(2)?,
                    topic_id: confirmed_topic(peer_id, row.get(3)?),
                })
            },
        )?
        .collect()
}

// Stream text locally without collecting messages or handing any content to the webview.
fn query_filtered(
    conn: &Connection,
    peer_id: i64,
    now: i64,
    filter: &Visibility,
    matcher: &filters::Matcher,
) -> rusqlite::Result<Vec<ChatActivityDay>> {
    if dialog_is_removed_checked(conn, peer_id)? {
        return Ok(Vec::new());
    }
    let blocked = serde_json::to_string(&filter.blocked)
        .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
    let mut stmt = conn.prepare_cached(FILTERED_SQL)?;
    let mut rows = stmt.query(params![
        peer_id,
        now,
        CHANNEL_ID_CEILING,
        blocked,
        filter.hide_replies
    ])?;
    let mut days: BTreeMap<String, ChatActivityDay> = BTreeMap::new();
    while let Some(row) = rows.next()? {
        let text = row.get_ref(4)?.as_str()?;
        if matcher.hides(text, row.get(3)?) {
            continue;
        }
        let day = row.get_ref(0)?.as_str()?;
        let id: i32 = row.get(1)?;
        if let Some(entry) = days.get_mut(day) {
            entry.count += 1;
            if id < entry.message_id {
                entry.message_id = id;
                entry.topic_id = confirmed_topic(peer_id, row.get(2)?);
            }
        } else {
            days.insert(
                day.to_owned(),
                ChatActivityDay {
                    date: day.to_owned(),
                    count: 1,
                    message_id: id,
                    topic_id: confirmed_topic(peer_id, row.get(2)?),
                },
            );
        }
    }
    Ok(days.into_values().collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::chats::ensure_live_dialog_inner;

    fn db() -> Connection {
        let mut conn = Connection::open_in_memory().unwrap();
        crate::store::ensure_migrated(&mut conn).unwrap();
        conn
    }

    fn local(conn: &Connection, time: &str) -> i64 {
        conn.query_row("SELECT unixepoch(?1, 'utc')", [time], |r| r.get(0))
            .unwrap()
    }

    fn insert(conn: &Connection, peer: i64, id: i32, date: i64) {
        conn.execute(
            "INSERT INTO messages
            (peer_id, id, date, sender_name, text, kind, outgoing, edited, image_w, image_h,
             file_name, file_size, playable, reactions, entities, duration)
            VALUES (?1, ?2, ?3, '', '', 'text', 0, 0, 0, 0, '', 0, 0, '[]', '[]', 0)",
            params![peer, id, date],
        )
        .unwrap();
    }

    #[test]
    fn memory_reader_keeps_the_original_database() {
        let database = crate::store::open(":memory:").unwrap();
        insert(&database.lock().unwrap(), 12, 1, 1_800_000_000);
        let count = database
            .with_read(|conn| {
                conn.query_row("SELECT count(*) FROM messages", [], |r| r.get::<_, i64>(0))
            })
            .unwrap();
        assert_eq!(count, 1);
    }

    #[test]
    fn wal_scans_allow_parallel_writes_and_see_only_committed_snapshots() {
        let dir = std::env::temp_dir().join(format!("alpha-activity-{}", rand::random::<u64>()));
        std::fs::create_dir(&dir).unwrap();
        let writer = crate::store::open(dir.join("cache.db")).unwrap();
        let peer = 12;
        let now = 1_800_000_000;
        insert(&writer.lock().unwrap(), peer, 1, now);
        let visibility = Visibility::default();
        let matcher = ActivityFilters::default().compile().unwrap();
        let check = |conn: &Connection, count| {
            let days = query(conn, peer, now, &visibility).unwrap();
            assert_eq!(days.len(), 1);
            assert_eq!((days[0].count, days[0].message_id), (count, 1));
            assert_eq!(
                query_filtered(conn, peer, now, &visibility, &matcher).unwrap(),
                days
            );
        };
        writer
            .with_read(|conn| {
                assert!(conn.is_readonly("main")?);
                check(conn, 1);
                // Keep one read transaction active while the WAL writer commits.
                insert(&writer.lock().unwrap(), peer, 2, now);
                check(conn, 1);
                Ok(())
            })
            .unwrap();
        writer
            .with_read(|conn| {
                check(conn, 2);
                Ok(())
            })
            .unwrap();
        {
            let mut writable = writer.lock().unwrap();
            let pending = writable.transaction().unwrap();
            insert(&pending, peer, 3, now);
            writer
                .with_read(|conn| {
                    check(conn, 2);
                    Ok(())
                })
                .unwrap();
            pending.rollback().unwrap();
        }
        writer
            .with_read(|conn| {
                check(conn, 2);
                Ok(())
            })
            .unwrap();
        drop(writer);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn filtered_days_share_moderation_bounds_and_use_the_first_visible_message() {
        let db = db();
        let now = local(&db, "2026-03-15 11:00:00");
        let peer = -1000000000023_i64;
        for (id, body) in [
            (1, "#реклама"),
            (2, "skip this"),
            (3, "blocked"),
            (4, "first"),
            (5, "last"),
            (6, "#ad"),
            (7, "expired"),
        ] {
            insert(
                &db,
                peer,
                id,
                now - match id {
                    6 => 86400,
                    7 => 365 * 86400,
                    _ => 0,
                },
            );
            db.execute(
                "UPDATE messages SET text=?1, topic_id=?2, sender_id=?3 WHERE id=?4",
                params![body, id + 10, if id == 3 { 12 } else { 11 }, id],
            )
            .unwrap();
        }
        let filter = Visibility {
            blocked: vec![12],
            ..Default::default()
        };
        let plain = ActivityFilters::default().compile().unwrap();
        assert_eq!(
            query_filtered(&db, peer, now, &filter, &plain).unwrap(),
            query(&db, peer, now, &filter).unwrap()
        );
        let rules = ActivityFilters {
            channel_ads: true,
            custom_rules: vec!["^skip".into()],
            ..Default::default()
        }
        .compile()
        .unwrap();
        assert_eq!(
            query_filtered(&db, peer, now, &filter, &rules).unwrap(),
            vec![ChatActivityDay {
                date: "2026-03-15".into(),
                count: 2,
                message_id: 4,
                topic_id: Some(14),
            }]
        );
    }

    #[test]
    fn calendar_days_include_today_and_leap_day_but_not_future_or_old_rows() {
        let db = db();
        let now = local(&db, "2025-02-27 15:00:00");
        let start = local(&db, "2024-02-29 00:00:00");
        let midnight = local(&db, "2025-02-27 00:00:00");
        for (i, time) in [start - 1, start, midnight - 1, midnight, now, now + 1]
            .into_iter()
            .enumerate()
        {
            insert(&db, 50, i as i32 + 1, time);
        }
        insert(&db, 51, 4, now);
        let days = query(&db, 50, now, &Visibility::default()).unwrap();
        assert_eq!(
            days.iter()
                .map(|d| (d.date.as_str(), d.count, d.message_id))
                .collect::<Vec<_>>(),
            [
                ("2024-02-29", 1, 2),
                ("2025-02-26", 1, 3),
                ("2025-02-27", 2, 4)
            ]
        );
    }

    #[test]
    fn local_midnights_surround_the_entire_calendar_day_across_clock_changes() {
        let db = db();
        for (peer, start, end) in [
            (1, "2025-03-09", "2025-03-10"),
            (2, "2025-11-02", "2025-11-03"),
            (3, "2025-03-30", "2025-03-31"),
            (4, "2025-10-26", "2025-10-27"),
        ] {
            let a = local(&db, start);
            let b = local(&db, end);
            for (id, date) in [(1, a), (2, b - 1), (3, b)] {
                insert(&db, peer, id, date);
            }
            let days = query(&db, peer, b, &Visibility::default()).unwrap();
            assert_eq!(days.len(), 2);
            assert_eq!((days[0].date.as_str(), days[0].count), (start, 2));
            assert_eq!((days[1].date.as_str(), days[1].count), (end, 1));
        }
    }

    #[test]
    fn excludes_removed_deleted_ephemeral_and_non_navigable_messages() {
        let db = db();
        let now = local(&db, "2026-12-01");
        for peer in [50, -60, CHANNEL_ID_CEILING - 70] {
            for id in -1..=5 {
                insert(&db, peer, id, now);
            }
            ensure_live_dialog_inner(&db, peer, "", "Test", None, 5).unwrap();
            db.execute(
                "INSERT INTO message_tombstones (peer_id, message_id, deleted_at, keep_locally)
                        VALUES (?1, 3, 1, 1)",
                [peer],
            )
            .unwrap();
        }
        db.execute_batch("UPDATE messages SET deleted=1 WHERE id=1;
                          UPDATE messages SET ephemeral=1 WHERE id=2;
                          INSERT INTO message_tombstones (peer_id, message_id, deleted_at) VALUES (0, 4, 1);
                          UPDATE dialogs SET removed=1 WHERE peer_id=50;").unwrap();
        let load = |peer| query(&db, peer, now, &Visibility::default()).unwrap();
        assert!(load(50).is_empty());
        assert!(load(123).is_empty());
        let group = load(-60);
        assert_eq!((group[0].count, group[0].message_id), (1, 5));
        let channel = load(CHANNEL_ID_CEILING - 70);
        assert_eq!((channel[0].count, channel[0].message_id), (2, 4));
    }

    #[test]
    fn blocked_senders_replies_and_missing_dm_senders_follow_chat_visibility() {
        let db = db();
        let now = local(&db, "2026-11-10");
        for peer in [50, -60] {
            for id in 1..=6 {
                insert(&db, peer, id, now);
            }
        }
        db.execute_batch(
            "UPDATE messages SET sender_id=50 WHERE id IN (1,4);
                          UPDATE messages SET sender_id=16 WHERE id IN (2,3,5);
                          UPDATE messages SET reply_to_id=1 WHERE id IN (2,3);
                          UPDATE messages SET outgoing=1 WHERE id IN (3,4);
                          UPDATE messages SET reply_to_id=4 WHERE id=5;",
        )
        .unwrap();
        let mut filter = Visibility {
            blocked: vec![50],
            ..Default::default()
        };
        assert_eq!(query(&db, 50, now, &filter).unwrap()[0].count, 4);
        assert_eq!(query(&db, -60, now, &filter).unwrap()[0].count, 5);
        filter.hide_replies = true;
        let dm = query(&db, 50, now, &filter).unwrap();
        assert_eq!((dm[0].count, dm[0].message_id), (3, 3));
        assert_eq!(query(&db, -60, now, &filter).unwrap()[0].count, 4);
        assert_eq!(
            query(&db, -60, now, &Visibility::default()).unwrap()[0].count,
            6
        );
    }

    #[test]
    fn topic_is_bound_to_the_first_visible_id_of_each_day_in_this_peer() {
        let db = db();
        let now = local(&db, "2026-12-01 12:00:00");
        let peer = CHANNEL_ID_CEILING - 70;
        for (id, topic) in [(95, Some(8)), (91, Some(1)), (92, Some(35)), (94, None)] {
            insert(&db, peer, id, now);
            db.execute(
                "UPDATE messages SET topic_id=?3 WHERE peer_id=?1 AND id=?2",
                params![peer, id, topic],
            )
            .unwrap();
        }
        insert(&db, peer - 1, 92, now);
        insert(&db, peer, 50, now - 86400);
        db.execute_batch(
            "UPDATE messages SET sender_id=17 WHERE id=91;
             UPDATE messages SET topic_id=1 WHERE id=50;",
        )
        .unwrap();
        let filter = Visibility {
            blocked: vec![17],
            ..Default::default()
        };
        let days = query(&db, peer, now, &filter).unwrap();
        assert_eq!(days.len(), 2);
        assert_eq!((days[0].message_id, days[0].topic_id), (50, Some(1)));
        assert_eq!(
            (days[1].count, days[1].message_id, days[1].topic_id),
            (3, 92, Some(35))
        );
        assert_eq!(serde_json::to_value(&days[1]).unwrap()["topicId"], 35);

        db.execute("UPDATE messages SET deleted=1 WHERE id=92", [])
            .unwrap();
        let days = query(&db, peer, now, &filter).unwrap();
        assert_eq!((days[1].message_id, days[1].topic_id), (94, None));
        assert!(
            serde_json::to_value(&days[1])
                .unwrap()
                .get("topicId")
                .is_none()
        );
    }

    #[test]
    fn topic_never_defaults_to_general_or_crosses_peer_kinds() {
        let peer = CHANNEL_ID_CEILING - 70;
        for id in [None, Some(0), Some(-1), Some(i64::MAX)] {
            assert_eq!(confirmed_topic(peer, id), None);
        }
        for peer in [50, -60] {
            assert_eq!(confirmed_topic(peer, Some(42)), None);
        }
    }

    #[test]
    fn only_seeks_the_requested_peers_live_index_and_tombstone_keys() {
        let db = db();
        let plan = db
            .prepare(&format!("EXPLAIN QUERY PLAN {DAYS_SQL}"))
            .unwrap()
            .query_map(
                params![42, 1_800_000_000, CHANNEL_ID_CEILING, "[51]", true],
                |r| r.get::<_, String>(3),
            )
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
            .join("\n");
        assert!(
            plan.contains("SEARCH m USING INDEX messages_live_by_peer"),
            "{plan}"
        );
        assert!(
            !["SCAN m ", "SCAN t ", "SCAN q "]
                .iter()
                .any(|s| plan.contains(s)),
            "{plan}"
        );
        assert!(plan.contains("SEARCH q USING PRIMARY KEY"), "{plan}");
        assert!(plan.contains("SEARCH anchor USING PRIMARY KEY"), "{plan}");
        assert_eq!(
            plan.matches("SEARCH t USING PRIMARY KEY").count(),
            2,
            "{plan}"
        );
    }
}
