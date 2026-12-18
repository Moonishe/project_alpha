//! Account-local journal. A cache miss is not proof that a chat is new:
//! initialize from a complete server generation before scheduling any mute.
use rusqlite::{Connection, params};

pub fn sync_policy(conn: &Connection, enabled: bool) -> rusqlite::Result<()> {
    let previous: bool = conn.query_row(
        "SELECT enabled FROM auto_mute_state WHERE id = 1",
        [],
        |r| r.get(0),
    )?;
    if previous == enabled {
        return Ok(());
    }
    let tx = conn.unchecked_transaction()?;
    // Turning on never changes existing chats, including ones seen while off.
    tx.execute(
        "INSERT OR IGNORE INTO auto_mute_peers(peer_id) SELECT peer_id FROM dialogs",
        [],
    )?;
    tx.execute(
        "UPDATE auto_mute_peers SET pending = 0, attempts = 0, retry_at = 0",
        [],
    )?;
    tx.execute(
        "UPDATE auto_mute_state SET enabled = ?1, ready = CASE WHEN ?1 THEN 0 ELSE ready END WHERE id = 1",
        [enabled],
    )?;
    tx.commit()
}

pub fn observe(conn: &Connection, peer_id: i64, kind: &str) -> rusqlite::Result<()> {
    if peer_id == 0 || kind == "saved" {
        return Ok(());
    }
    conn.execute(
        "INSERT OR IGNORE INTO auto_mute_peers(peer_id, pending)
         SELECT ?1, ready AND enabled FROM auto_mute_state WHERE id = 1",
        [peer_id],
    )?;
    Ok(())
}

pub fn baseline_ready(conn: &Connection) -> rusqlite::Result<bool> {
    conn.query_row("SELECT ready FROM auto_mute_state WHERE id = 1", [], |r| {
        r.get(0)
    })
}

pub fn remember_existing(conn: &Connection, peer_id: i64) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT OR IGNORE INTO auto_mute_peers(peer_id) VALUES (?1)",
        [peer_id],
    )?;
    Ok(())
}

pub fn finish_baseline(conn: &Connection) -> rusqlite::Result<()> {
    let ready: bool =
        conn.query_row("SELECT ready FROM auto_mute_state WHERE id = 1", [], |r| {
            r.get(0)
        })?;
    if ready {
        return Ok(());
    }
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "INSERT OR IGNORE INTO auto_mute_peers(peer_id) SELECT peer_id FROM dialogs",
        [],
    )?;
    tx.execute("UPDATE auto_mute_state SET ready = 1 WHERE id = 1", [])?;
    tx.commit()
}

pub fn due(conn: &Connection, now: i64) -> rusqlite::Result<Vec<i64>> {
    conn.prepare_cached(
        "SELECT peer_id FROM auto_mute_peers WHERE pending = 1 AND retry_at <= ?1
         AND (SELECT retry_at FROM auto_mute_state WHERE id = 1) <= ?1
         ORDER BY retry_at, peer_id LIMIT 8",
    )?
    .query_map([now], |r| r.get(0))?
    .collect()
}

/// Earliest persisted time when any pending peer is eligible for another
/// attempt. `retry_at` in the account state carries flood waits across every
/// peer, so it participates in each candidate's effective deadline.
pub fn next_due(conn: &Connection) -> rusqlite::Result<Option<i64>> {
    conn.query_row(
        "SELECT MIN(MAX(peer.retry_at, state.retry_at))
         FROM auto_mute_peers AS peer CROSS JOIN auto_mute_state AS state
         WHERE peer.pending = 1",
        [],
        |r| r.get(0),
    )
}

pub fn pending(conn: &Connection, peer_id: i64) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM auto_mute_peers WHERE peer_id = ?1 AND pending = 1)",
        [peer_id],
        |r| r.get(0),
    )
}

pub fn cancel(conn: &Connection, peer_id: i64) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE auto_mute_peers SET pending = 0, attempts = 0, retry_at = 0 WHERE peer_id = ?1",
        [peer_id],
    )?;
    Ok(())
}

pub fn failed(
    conn: &Connection,
    peer_id: i64,
    now: i64,
    wait_seconds: u32,
) -> rusqlite::Result<()> {
    // Telegram's flood wait covers the account, including other queued peers.
    conn.execute(
        "UPDATE auto_mute_state SET retry_at = MAX(retry_at, ?1) WHERE id = 1",
        [now.saturating_add(i64::from(wait_seconds))],
    )?;
    conn.execute(
        "UPDATE auto_mute_peers SET attempts = MIN(attempts + 1, 8),
         retry_at = ?2 + MIN(5 * (1 << MIN(attempts, 8)), 900)
         WHERE peer_id = ?1 AND pending = 1",
        params![peer_id, now],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store;

    #[test]
    fn first_sync_and_chats_seen_while_off_are_never_muted() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        sync_policy(&conn, true).unwrap();
        observe(&conn, 1, "user").unwrap();
        assert!(due(&conn, 0).unwrap().is_empty());
        finish_baseline(&conn).unwrap();
        observe(&conn, 1, "user").unwrap();
        observe(&conn, 2, "channel").unwrap();
        observe(&conn, 42, "saved").unwrap();
        assert_eq!(due(&conn, 0).unwrap(), [2]);
        sync_policy(&conn, false).unwrap();
        observe(&conn, 3, "group").unwrap();
        sync_policy(&conn, true).unwrap();
        assert!(
            !baseline_ready(&conn).unwrap(),
            "each opt-in refreshes server-only existing chats"
        );
        observe(&conn, 2, "channel").unwrap();
        observe(&conn, 3, "group").unwrap();
        remember_existing(&conn, 5).unwrap();
        assert!(due(&conn, 0).unwrap().is_empty());
        finish_baseline(&conn).unwrap();
        observe(&conn, 5, "channel").unwrap();
        observe(&conn, 4, "user").unwrap();
        assert_eq!(due(&conn, 0).unwrap(), [4]);
    }

    #[test]
    fn retry_and_manual_choice_are_account_isolated() {
        let a = store::open(":memory:").unwrap();
        let b = store::open(":memory:").unwrap();
        let a = a.lock().unwrap();
        let b = b.lock().unwrap();
        for conn in [&*a, &*b] {
            sync_policy(conn, true).unwrap();
            finish_baseline(conn).unwrap();
            observe(conn, 7, "user").unwrap();
        }
        failed(&a, 7, 100, 0).unwrap();
        assert!(due(&a, 104).unwrap().is_empty());
        assert_eq!(due(&a, 105).unwrap(), [7]);
        assert_eq!(next_due(&a).unwrap(), Some(105));
        assert_eq!(due(&b, 100).unwrap(), [7]);
        assert_eq!(next_due(&b).unwrap(), Some(0));
        cancel(&a, 7).unwrap();
        assert_eq!(next_due(&a).unwrap(), None);
        observe(&a, 7, "user").unwrap();
        assert!(!pending(&a, 7).unwrap());
        assert!(pending(&b, 7).unwrap());
    }

    #[test]
    fn enabling_adopts_existing_cached_chats_without_muting_them() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        conn.execute(
            "INSERT INTO dialogs(position, peer_id, kind, title, last_text, last_date,
             last_outgoing, unread, pinned, archived, read_outbox, unread_reactions,
             last_id, muted, contact, bot)
             VALUES (0, 77, 'user', 'Existing', '', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)",
            [],
        )
        .unwrap();
        sync_policy(&conn, true).unwrap();
        finish_baseline(&conn).unwrap();
        observe(&conn, 77, "user").unwrap();
        observe(&conn, 78, "channel").unwrap();
        assert_eq!(due(&conn, 0).unwrap(), [78]);
    }

    #[test]
    fn pending_and_baseline_survive_reopening_the_account_database() {
        let path = std::env::temp_dir().join(format!(
            "project-alpha-auto-mute-{}.sqlite",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&path);
        {
            let db = store::open(&path).unwrap();
            let conn = db.lock().unwrap();
            sync_policy(&conn, true).unwrap();
            finish_baseline(&conn).unwrap();
            observe(&conn, 7, "channel").unwrap();
            failed(&conn, 7, 100, 0).unwrap();
        }
        {
            let db = store::open(&path).unwrap();
            let conn = db.lock().unwrap();
            sync_policy(&conn, true).unwrap();
            assert!(due(&conn, 104).unwrap().is_empty());
            assert_eq!(due(&conn, 105).unwrap(), [7]);
            observe(&conn, 8, "group").unwrap();
            assert!(pending(&conn, 8).unwrap());
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn an_observation_rolled_back_with_its_update_can_retry() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        sync_policy(&conn, true).unwrap();
        finish_baseline(&conn).unwrap();
        {
            let tx = conn.unchecked_transaction().unwrap();
            observe(&tx, 7, "user").unwrap();
        }
        assert!(due(&conn, 0).unwrap().is_empty());
        observe(&conn, 7, "user").unwrap();
        assert_eq!(due(&conn, 0).unwrap(), [7]);
    }

    #[test]
    fn telegram_flood_wait_defers_every_peer_in_the_account() {
        let db = store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        sync_policy(&conn, true).unwrap();
        finish_baseline(&conn).unwrap();
        observe(&conn, 1, "user").unwrap();
        observe(&conn, 2, "channel").unwrap();
        failed(&conn, 1, 100, 3600).unwrap();
        assert_eq!(next_due(&conn).unwrap(), Some(3700));
        assert!(due(&conn, 3699).unwrap().is_empty());
        assert_eq!(due(&conn, 3700).unwrap(), [2, 1]);
    }
}
