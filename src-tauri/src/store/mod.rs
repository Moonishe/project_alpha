//! The single local SQLite database: the Telegram session and the cache of
//! dialogs and messages share one connection.

pub mod chats;
pub mod session;

use std::path::Path;
use std::sync::{Arc, Mutex};

use rusqlite::Connection;

/// One connection shared by everything that touches the database. SQLite
/// serializes writers anyway, and one connection keeps one page cache.
pub type Db = Arc<Mutex<Connection>>;

const SCHEMA_VERSION: i64 = 24;

pub fn open(path: impl AsRef<Path>) -> rusqlite::Result<Db> {
    let path = path.as_ref();
    let mut conn = match connect(path) {
        Ok(conn) if is_healthy(&conn) => conn,
        // A damaged file (a crash or a disk hiccup mid-write) would break
        // every cached list and history for good. The cache can always be
        // fetched again; the sign-in is kept whenever its rows still read.
        broken => {
            let saved = broken.map(|conn| salvage(&conn)).unwrap_or_default();
            set_aside(path);
            let mut conn = connect(path)?;
            migrate(&mut conn)?;
            restore(&mut conn, &saved);
            log(path, &format!("rebuilt; healthy now: {}", is_healthy(&conn)));
            conn
        }
    };
    migrate(&mut conn)?;
    Ok(Arc::new(Mutex::new(conn)))
}

/// Opens a database for read-only counters: the connection pragmas only,
/// without the `quick_check` page sweep or migrations. Reopening every
/// account's database on each unread sweep made the health check — a read
/// of EVERY page — the heaviest recurring IO in the app. A damaged file
/// simply fails to read here (callers fall back to 0); the full `open`
/// repairs it on the next real use.
pub fn open_light(path: impl AsRef<Path>) -> rusqlite::Result<Db> {
    Ok(Arc::new(Mutex::new(connect(path.as_ref())?)))
}

fn connect(path: &Path) -> rusqlite::Result<Connection> {
    let conn = Connection::open(path)?;
    // WAL keeps readers and the writer from blocking each other; NORMAL is
    // durable across app crashes, which is what matters for the auth key.
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    // Negative means KiB: cap the page cache at 2 MiB.
    conn.pragma_update(None, "cache_size", -2048)?;
    // Light readers (open_light) share the file with the writer connection;
    // without a busy timeout a concurrent write would surface SQLITE_BUSY.
    conn.pragma_update(None, "busy_timeout", 5000)?;
    // The hot statement set outgrew rusqlite's default 16-entry cache;
    // a bigger cache avoids LRU churn and re-preparation on every call.
    conn.set_prepared_statement_cache_capacity(64);
    Ok(conn)
}

/// `quick_check` reads every page once: a few milliseconds for this database.
fn is_healthy(conn: &Connection) -> bool {
    conn.query_row("PRAGMA quick_check", [], |row| row.get::<_, String>(0))
        .is_ok_and(|result| result == "ok")
}

/// The session's tables, in the order they are restored.
const SESSION_TABLES: [&str; 5] = ["dc_home", "dc_option", "peer_info", "update_state", "channel_state"];

type Rows = Vec<(&'static str, Vec<Vec<rusqlite::types::Value>>)>;

/// Reads whatever session rows still read from a damaged database.
fn salvage(conn: &Connection) -> Rows {
    let mut saved = Vec::new();
    for table in SESSION_TABLES {
        let rows = (|| -> rusqlite::Result<Vec<Vec<rusqlite::types::Value>>> {
            let mut statement = conn.prepare(&format!("SELECT * FROM {table}"))?;
            let columns = statement.column_count();
            let rows = statement.query_map([], |row| {
                (0..columns).map(|index| row.get(index)).collect()
            })?;
            rows.collect()
        })();
        if let Ok(rows) = rows {
            saved.push((table, rows));
        }
    }
    saved
}

/// Gets the damaged file out of the way: moved aside when possible (kept
/// once, for a look if it recurs), emptied in place otherwise. Windows will
/// not rename a file that anything still holds open, but it can be emptied,
/// and an empty file is a valid new database.
fn set_aside(path: &Path) {
    let name = |suffix: &str| {
        let mut name = path.as_os_str().to_owned();
        name.push(suffix);
        std::path::PathBuf::from(name)
    };
    let mut moved = Ok(());
    for _ in 0..10 {
        moved = std::fs::rename(path, name(".damaged"));
        if moved.is_ok() || !path.exists() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    let empty = |file: &Path| std::fs::OpenOptions::new().write(true).truncate(true).open(file).map(drop);
    let mut emptied = Ok(());
    if moved.is_err() && path.exists() {
        let _ = std::fs::copy(path, name(".damaged"));
        emptied = empty(path);
    }
    // A leftover journal would be replayed into the new database.
    for journal in [name("-wal"), name("-shm")] {
        if std::fs::remove_file(&journal).is_err() && journal.exists() {
            let _ = empty(&journal);
        }
    }
    log(path, &format!("database was damaged; moved aside: {moved:?}, emptied in place: {emptied:?}"));
}

/// Appends a line to `oxigram.log` next to the database. Rare events only.
fn log(db_path: &Path, line: &str) {
    use std::io::Write;
    let file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(db_path.with_file_name("oxigram.log"));
    if let Ok(mut file) = file {
        let seconds = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_secs());
        let _ = writeln!(file, "{seconds} {line}");
    }
}

fn restore(conn: &mut Connection, saved: &Rows) {
    let Ok(tx) = conn.transaction() else { return };
    for (table, rows) in saved {
        for row in rows {
            let marks = vec!["?"; row.len()].join(", ");
            let sql = format!("INSERT OR REPLACE INTO {table} VALUES ({marks})");
            let _ = tx.execute(&sql, rusqlite::params_from_iter(row));
        }
    }
    let _ = tx.commit();
}

fn migrate(conn: &mut Connection) -> rusqlite::Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version >= SCHEMA_VERSION {
        return Ok(());
    }

    let tx = conn.transaction()?;
    if version < 1 {
        // Same layout as grammers' own SQLite session storage.
        tx.execute_batch(
            "CREATE TABLE dc_home (
                dc_id INTEGER NOT NULL,
                PRIMARY KEY (dc_id));
             CREATE TABLE dc_option (
                dc_id INTEGER NOT NULL,
                ipv4 TEXT NOT NULL,
                ipv6 TEXT NOT NULL,
                auth_key BLOB,
                PRIMARY KEY (dc_id));
             CREATE TABLE peer_info (
                peer_id INTEGER NOT NULL,
                hash INTEGER,
                subtype INTEGER,
                PRIMARY KEY (peer_id));
             CREATE TABLE update_state (
                pts INTEGER NOT NULL,
                qts INTEGER NOT NULL,
                date INTEGER NOT NULL,
                seq INTEGER NOT NULL);
             CREATE TABLE channel_state (
                peer_id INTEGER NOT NULL,
                pts INTEGER NOT NULL,
                PRIMARY KEY (peer_id));",
        )?;
    }
    if version < 14 {
        tx.execute_batch(chats::SCHEMA)?;
    }
    if version < 15 {
        // Ghost mode's per-chat exceptions: a listed peer still gets read
        // receipts when the global switch is on. Anti-delete keeps deleted
        // rows in the cache (flagged instead of dropped), so the messages
        // table gains a flag, the time of deletion, and where the media
        // file was preserved to.
        tx.execute_batch(
            "CREATE TABLE ghost_exceptions (
                peer_id INTEGER NOT NULL,
                PRIMARY KEY (peer_id)) WITHOUT ROWID;
             ALTER TABLE messages ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE messages ADD COLUMN deleted_at INTEGER;
             ALTER TABLE messages ADD COLUMN media_path TEXT;",
        )?;
    }
    if version < 16 {
        // Chat caching: `removed` marks dialog rows kept locally after the
        // user deleted the chat on the server, so a full dialog resync
        // (`save_dialogs` with `preserve_removed`) can spare them while
        // still replacing every normal row.
        tx.execute_batch(
            "ALTER TABLE dialogs ADD COLUMN removed INTEGER NOT NULL DEFAULT 0;",
        )?;
    }
    if version < 17 {
        // Account-wide deletion lookups (`WHERE id = ? AND peer_id > ceiling`)
        // cannot use the (peer_id, id) primary key of the WITHOUT ROWID
        // messages table — without this index every such lookup scans the
        // whole cache. A full index, not partial: the ceiling arrives as a
        // bound parameter, and the planner cannot prove a partial index's
        // predicate from a parameter at prepare time.
        tx.execute_batch("CREATE INDEX IF NOT EXISTS messages_by_id ON messages(id);")?;
    }
    if version < 18 {
        // Ghost mode: the server never learns the chat was read, so its
        // dialog pages keep reporting unread. `ghost_read` marks the chats
        // whose local zero is the truth, until a new message arrives.
        tx.execute_batch(
            "ALTER TABLE dialogs ADD COLUMN ghost_read INTEGER NOT NULL DEFAULT 0;",
        )?;
    }
    if version < 19 {
        // AyuMode spy suite: when the other side read our messages
        // (ReadHistoryOutbox), and when contacts were last online
        // (UserStatus). Local-only history, capped per peer.
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS read_receipts (
                peer_id INTEGER NOT NULL,
                max_id INTEGER NOT NULL,
                at INTEGER NOT NULL);
             CREATE INDEX IF NOT EXISTS receipts_by_peer ON read_receipts(peer_id, at);
             CREATE TABLE IF NOT EXISTS last_seen (
                peer_id INTEGER NOT NULL PRIMARY KEY,
                kind TEXT NOT NULL,
                at INTEGER NOT NULL);",
        )?;
    }
    if version < 20 {
        // Ghost typing's per-chat exceptions: a listed peer still sees the
        // typing notice while the global switch hides it everywhere else.
        // A table separate from ghost_exceptions so the read and typing
        // overrides stay independent of each other.
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS ghost_typing_exceptions (
                peer_id INTEGER NOT NULL PRIMARY KEY) WITHOUT ROWID;",
        )?;
    }
    if version < 21 {
        // Stripped thumbnails ride with the cached rows so history loads
        // show the instant placeholder without a network round-trip.
        tx.execute_batch("ALTER TABLE messages ADD COLUMN stripped TEXT;")?;
    }
    if version < 22 {
        // AyuMode edit history: every edit archives the PREVIOUS text and
        // entities before the upsert overwrites them, so the user can see
        // what a message said before it was changed.
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS edited_message (
                peer_id INTEGER NOT NULL,
                message_id INTEGER NOT NULL,
                text TEXT NOT NULL,
                entities TEXT NOT NULL,
                date INTEGER NOT NULL,
                saved_at INTEGER NOT NULL);
             CREATE INDEX IF NOT EXISTS revisions_by_message
                ON edited_message(peer_id, message_id, saved_at);",
        )?;
    }
    if version < 23 {
        // Wave D: forward header (name + original date), poll payload
        // (JSON) with its id for update matching, and the local pin order
        // for unlimited device-only pins.
        tx.execute_batch(
            "ALTER TABLE messages ADD COLUMN fwd_name TEXT NOT NULL DEFAULT '';
             ALTER TABLE messages ADD COLUMN fwd_date INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE messages ADD COLUMN poll_json TEXT;
             ALTER TABLE messages ADD COLUMN poll_id INTEGER;
             ALTER TABLE dialogs ADD COLUMN local_pin_order INTEGER NOT NULL DEFAULT 0;
             CREATE INDEX IF NOT EXISTS messages_by_poll
                ON messages(poll_id) WHERE poll_id IS NOT NULL;",
        )?;
    }
    if version < 24 {
        // Durable side tables: ghost-read markers and device-only pins must
        // survive a MULTI-PAGE full resync — the dialogs rows themselves are
        // DELETEd (default mode) or OR REPLACEd page by page, so a marker
        // collected from a row this page does not re-insert would be lost.
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS ghost_read_peers (
                peer_id INTEGER NOT NULL,
                PRIMARY KEY (peer_id)) WITHOUT ROWID;
             CREATE TABLE IF NOT EXISTS local_pins (
                peer_id INTEGER NOT NULL,
                pin_order INTEGER NOT NULL,
                PRIMARY KEY (peer_id)) WITHOUT ROWID;
             INSERT OR IGNORE INTO ghost_read_peers
                SELECT peer_id FROM dialogs WHERE ghost_read = 1;
             INSERT OR IGNORE INTO local_pins
                SELECT peer_id, local_pin_order FROM dialogs WHERE local_pin_order > 0;",
        )?;
    }
    // The TTL column landed in the fresh-create schema mid-fork WITHOUT a
    // migration: pre-fork (v14) and early-fork (v15) databases never gained
    // it, and every message query fails without it. Guarded by the actual
    // column set, not the version — later fresh schemas already carry it.
    {
        let mut stmt = tx.prepare("PRAGMA table_info(messages)")?;
        let columns = stmt
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if !columns.iter().any(|name| name == "ephemeral") {
            tx.execute_batch(
                "ALTER TABLE messages ADD COLUMN ephemeral INTEGER NOT NULL DEFAULT 0;",
            )?;
        }
    }
    // PRAGMA arguments cannot be bound; the value is a constant, not user input.
    tx.execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION}"))?;
    tx.commit()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_damaged_file_is_replaced_and_still_opens() {
        let dir = std::env::temp_dir().join(format!("oxigram-damaged-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("oxigram.db");
        {
            let db = open(&path).unwrap();
            let conn = db.lock().unwrap();
            conn.execute("INSERT INTO dc_home (dc_id) VALUES (4)", []).unwrap();
            conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)").unwrap();
        }
        // Scribble over everything after the first page (the schema stays).
        let mut bytes = std::fs::read(&path).unwrap();
        for byte in bytes.iter_mut().skip(4096) {
            *byte = 0xA5;
        }
        std::fs::write(&path, &bytes).unwrap();

        let db = open(&path).unwrap();
        let conn = db.lock().unwrap();
        assert!(is_healthy(&conn));
        let count: i64 = conn.query_row("SELECT count(*) FROM messages", [], |row| row.get(0)).unwrap();
        assert_eq!(count, 0);
        assert!(dir.join("oxigram.db.damaged").exists());
        drop(conn);
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Windows refuses to rename a file that is open elsewhere; the repair
    /// must still leave a working database.
    #[test]
    fn a_damaged_file_held_open_is_emptied_in_place() {
        let dir = std::env::temp_dir().join(format!("oxigram-held-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("oxigram.db");
        {
            let db = open(&path).unwrap();
            let conn = db.lock().unwrap();
            conn.execute("INSERT INTO update_state (pts, qts, date, seq) VALUES (1, 2, 3, 4)", []).ok();
            conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)").unwrap();
        }
        let mut bytes = std::fs::read(&path).unwrap();
        for byte in bytes.iter_mut().skip(8192) {
            *byte = 0xA5;
        }
        std::fs::write(&path, &bytes).unwrap();
        let holder = Connection::open(&path).unwrap();

        let db = open(&path).unwrap();
        let conn = db.lock().unwrap();
        assert!(is_healthy(&conn));
        let count: i64 = conn.query_row("SELECT count(*) FROM messages", [], |row| row.get(0)).unwrap();
        assert_eq!(count, 0);
        drop(conn);
        drop(db);
        drop(holder);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The light open skips migrations: no cache tables are created, the
    /// pragmas are set, and the full open still builds everything.
    #[test]
    fn light_open_skips_migrations() {
        let dir = std::env::temp_dir().join(format!("oxigram-light-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("oxigram.db");
        {
            let db = open_light(&path).unwrap();
            let conn = db.lock().unwrap();
            let tables: i64 = conn
                .query_row("SELECT count(*) FROM sqlite_master WHERE name = 'dialogs'", [], |row| row.get(0))
                .unwrap();
            assert_eq!(tables, 0, "the light open must not create the cache schema");
            let wal: String = conn.query_row("PRAGMA journal_mode", [], |row| row.get(0)).unwrap();
            assert_eq!(wal, "wal");
        }
        let db = open(&path).unwrap();
        let conn = db.lock().unwrap();
        let tables: i64 = conn
            .query_row("SELECT count(*) FROM sqlite_master WHERE name = 'dialogs'", [], |row| row.get(0))
            .unwrap();
        assert_eq!(tables, 1, "the full open builds the schema");
        drop(conn);
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The account-wide message-id index exists on a fresh database and is
    /// added to a v16 one on the next open (the migration path real installs
    /// take).
    #[test]
    fn account_wide_id_lookups_have_an_index() {
        let dir = std::env::temp_dir().join(format!("oxigram-index-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("oxigram.db");
        let has_index = |conn: &Connection| -> bool {
            let mut stmt = conn.prepare("PRAGMA index_list(messages)").unwrap();
            let names = stmt
                .query_map([], |row| row.get::<_, String>(1))
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap();
            names.iter().any(|name| name == "messages_by_id")
        };
        {
            let db = open(&path).unwrap();
            let conn = db.lock().unwrap();
            assert!(has_index(&conn), "a fresh database has the index");
            // Rewind to a v16 database: the next open must re-add the index
            // (and the later migrations' objects, dropped here so their
            // CREATE/ALTER statements can re-run).
            conn.execute_batch(
                "DROP INDEX messages_by_id;
                 ALTER TABLE dialogs DROP COLUMN ghost_read;
                 DROP TABLE read_receipts;
                 DROP TABLE last_seen;
                 ALTER TABLE messages DROP COLUMN stripped;
                 ALTER TABLE messages DROP COLUMN fwd_name;
                 ALTER TABLE messages DROP COLUMN fwd_date;
                 ALTER TABLE messages DROP COLUMN poll_json;
                 DROP INDEX messages_by_poll;
                 ALTER TABLE messages DROP COLUMN poll_id;
                 ALTER TABLE dialogs DROP COLUMN local_pin_order;
                 DROP TABLE ghost_read_peers;
                 DROP TABLE local_pins;
                 PRAGMA user_version = 16;",
            )
            .unwrap();
        }
        let db = open(&path).unwrap();
        let conn = db.lock().unwrap();
        assert!(has_index(&conn), "a v16 database gains the index on open");
        drop(conn);
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A REAL pre-fork (v14) database: the TTL column landed in the fresh
    /// schema mid-fork without a migration, so the upgrade must add it by a
    /// column-set guard, not by version — every message query fails without it.
    #[test]
    fn a_pre_fork_database_gains_the_ephemeral_column() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE dialogs (
                position INTEGER PRIMARY KEY, peer_id INTEGER NOT NULL UNIQUE,
                kind TEXT NOT NULL, title TEXT NOT NULL, last_text TEXT NOT NULL,
                last_date INTEGER NOT NULL, last_outgoing INTEGER NOT NULL,
                unread INTEGER NOT NULL, pinned INTEGER NOT NULL, archived INTEGER NOT NULL,
                photo_id TEXT, read_outbox INTEGER NOT NULL, unread_reactions INTEGER NOT NULL,
                last_id INTEGER NOT NULL, muted INTEGER NOT NULL, contact INTEGER NOT NULL,
                bot INTEGER NOT NULL);
             CREATE TABLE messages (
                peer_id INTEGER NOT NULL, id INTEGER NOT NULL, sender_id INTEGER,
                sender_name TEXT NOT NULL, date INTEGER NOT NULL, text TEXT NOT NULL,
                kind TEXT NOT NULL, outgoing INTEGER NOT NULL, edited INTEGER NOT NULL,
                image_w INTEGER NOT NULL, image_h INTEGER NOT NULL, file_name TEXT NOT NULL,
                file_size INTEGER NOT NULL, playable INTEGER NOT NULL, grouped_id TEXT,
                reactions TEXT NOT NULL, reply_to_id INTEGER, entities TEXT NOT NULL,
                web TEXT, duration INTEGER NOT NULL,
                PRIMARY KEY (peer_id, id)) WITHOUT ROWID;
             PRAGMA user_version = 14;",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages (peer_id, id, sender_name, date, text, kind, outgoing, edited,
                image_w, image_h, file_name, file_size, playable, reactions, entities, duration)
             VALUES (7, 1, 'Ann', 100, 'hi', 'text', 0, 0, 0, 0, '', 0, 0, '[]', '[]', 0)",
            [],
        )
        .unwrap();
        migrate(&mut conn).unwrap();
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(version, SCHEMA_VERSION);
        // The whole message surface works again: write and read the TTL column.
        conn.execute("UPDATE messages SET ephemeral = 1 WHERE peer_id = 7 AND id = 1", []).unwrap();
        let ephemeral: i32 = conn
            .query_row("SELECT ephemeral FROM messages WHERE peer_id = 7 AND id = 1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(ephemeral, 1);
        // The v24 side tables exist and the ghost sync writes them.
        chats::set_ghost_read(&conn, 7, true).unwrap();
        let marked: i64 = conn
            .query_row("SELECT COUNT(*) FROM ghost_read_peers", [], |r| r.get(0))
            .unwrap();
        assert_eq!(marked, 1);
    }
}
