//! The single local SQLite database: the Telegram session and the cache of
//! dialogs and messages share one connection.

pub mod auto_mute;
pub mod chats;
pub mod session;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, LockResult, Mutex, MutexGuard, TryLockError, TryLockResult};

use rusqlite::{Connection, ErrorCode, OpenFlags};

/// One account-local SQLite handle: one serialized writer/session connection
/// plus two read-only connections for long scans and independent cache reads.
/// The writer remains exposed through `lock`/`try_lock` for existing mutation
/// and transaction paths. Readers must opt in through `with_read` so a write
/// can never accidentally run against a read-only handle.
pub type Db = Arc<Database>;

const READER_COUNT: usize = 2;
const DB_BLOCKING_SLOTS: usize = READER_COUNT + 1;
const OPTIMIZE_INTERVAL_SECS: u64 = 24 * 60 * 60;

pub struct Database {
    writer: Mutex<Connection>,
    readers: Option<[Mutex<Connection>; READER_COUNT]>,
    /// Bound blocking-pool work waiting for the account's writer/readers.
    /// The permit is moved into the blocking closure so cancellation of its
    /// async caller cannot release capacity while SQLite work still runs.
    blocking_slots: Arc<tokio::sync::Semaphore>,
    next_reader: AtomicUsize,
    last_optimize: AtomicU64,
}

impl Database {
    /// Backward-compatible access to the serialized write/session connection.
    pub fn lock(&self) -> LockResult<MutexGuard<'_, Connection>> {
        self.writer.lock()
    }

    /// Backward-compatible non-blocking access to the write/session connection.
    pub fn try_lock(&self) -> TryLockResult<MutexGuard<'_, Connection>> {
        self.writer.try_lock()
    }

    /// A comparable revision for the account database. `data_version` is
    /// meaningful only on the same connection, so sample it from the single
    /// writer connection every time. `total_changes` catches commits made on
    /// that writer; `data_version` catches commits made through any other
    /// SQLite connection (such as a short-lived maintenance handle).
    pub(crate) fn change_revision(&self) -> rusqlite::Result<(i64, u64)> {
        let conn = self.writer.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let external = conn.query_row("PRAGMA data_version", [], |row| row.get(0))?;
        Ok((external, conn.total_changes()))
    }

    /// Run a query on one of the read-only WAL connections. Concurrent calls
    /// are distributed round-robin and may use both connections at once. If
    /// both are busy, wait for the next slot; memory databases and `open_light`
    /// intentionally have no pool and use their single connection instead.
    /// Each closure runs in one read transaction so multiple SELECTs observe
    /// the same WAL snapshot while a writer commits concurrently.
    pub fn with_read<T>(
        &self,
        run: impl FnOnce(&Connection) -> rusqlite::Result<T>,
    ) -> Result<T, crate::error::UiError> {
        let Some(readers) = &self.readers else {
            let conn = self
                .writer
                .lock()
                .map_err(crate::error::UiError::internal)?;
            let tx = conn.unchecked_transaction()?;
            let result = run(&tx)?;
            tx.commit()?;
            return Ok(result);
        };

        let first = self.next_reader.fetch_add(1, Ordering::Relaxed) % READER_COUNT;
        let mut poisoned = None;
        for offset in 0..READER_COUNT {
            match readers[(first + offset) % READER_COUNT].try_lock() {
                Ok(conn) => {
                    let tx = conn.unchecked_transaction()?;
                    let result = run(&tx)?;
                    tx.commit()?;
                    return Ok(result);
                }
                Err(TryLockError::WouldBlock) => {}
                Err(TryLockError::Poisoned(err)) => poisoned = Some(err),
            }
        }
        if let Some(err) = poisoned {
            return Err(crate::error::UiError::internal(err));
        }
        let conn = readers[first]
            .lock()
            .map_err(crate::error::UiError::internal)?;
        let tx = conn.unchecked_transaction()?;
        let result = run(&tx)?;
        tx.commit()?;
        Ok(result)
    }

    /// `shrink_dbs` runs from the blocking pool after the periodic WAL
    /// checkpoint. Refresh planner statistics at most once a day, and skip if
    /// foreground work owns the writer connection.
    fn maybe_optimize_writer(&self) {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        let last = self.last_optimize.load(Ordering::Relaxed);
        if now.saturating_sub(last) < OPTIMIZE_INTERVAL_SECS {
            return;
        }
        let Ok(conn) = self.writer.try_lock() else {
            return;
        };
        if self
            .last_optimize
            .compare_exchange(last, now, Ordering::AcqRel, Ordering::Relaxed)
            .is_err()
        {
            return;
        }
        if let Err(err) = conn.execute_batch("PRAGMA optimize") {
            let _ = self.last_optimize.compare_exchange(
                now,
                last,
                Ordering::AcqRel,
                Ordering::Relaxed,
            );
            tracing::debug!("SQLite periodic PRAGMA optimize skipped: {err}");
        }
    }

    fn shrink_idle_connections(&self) {
        self.maybe_optimize_writer();
        if let Ok(conn) = self.writer.try_lock() {
            conn.flush_prepared_statement_cache();
            if let Err(err) = conn.execute_batch("PRAGMA shrink_memory") {
                tracing::debug!("shrink_dbs: writer shrink_memory failed: {err}");
            }
        }
        if let Some(readers) = &self.readers {
            for reader in readers {
                if let Ok(conn) = reader.try_lock() {
                    conn.flush_prepared_statement_cache();
                    if let Err(err) = conn.execute_batch("PRAGMA shrink_memory") {
                        tracing::debug!("shrink_dbs: reader shrink_memory failed: {err}");
                    }
                }
            }
        }
    }
}

fn wrap_db(writer: Connection, readers: Option<[Connection; READER_COUNT]>) -> Db {
    Arc::new(Database {
        writer: Mutex::new(writer),
        readers: readers.map(|[first, second]| [Mutex::new(first), Mutex::new(second)]),
        blocking_slots: Arc::new(tokio::sync::Semaphore::new(DB_BLOCKING_SLOTS)),
        next_reader: AtomicUsize::new(0),
        last_optimize: AtomicU64::new(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs(),
        ),
    })
}

/// `SELECT`-only counterpart to `chats::with_db_async`. It routes the closure
/// to the account's independent read-only WAL connections.
pub async fn with_db_read_async<T, F>(db: &Db, run: F) -> Result<T, crate::error::UiError>
where
    T: Send + 'static,
    F: FnOnce(&Connection) -> rusqlite::Result<T> + Send + 'static,
{
    let db = Arc::clone(db);
    let work_db = Arc::clone(&db);
    run_db_blocking(db.as_ref(), move || work_db.with_read(run)).await
}

/// Run synchronous account-database work without letting lock waiters consume
/// an unbounded number of Tokio blocking-pool threads.
pub(crate) async fn run_db_blocking<T, F>(
    db: &Database,
    run: F,
) -> Result<T, crate::error::UiError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, crate::error::UiError> + Send + 'static,
{
    let permit = Arc::clone(&db.blocking_slots)
        .acquire_owned()
        .await
        .map_err(crate::error::UiError::internal)?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        run()
    })
    .await
    .map_err(crate::error::UiError::internal)?
}

const SCHEMA_VERSION: i64 = 55;

pub fn open(path: impl AsRef<Path>) -> rusqlite::Result<Db> {
    let path = path.as_ref();
    let mut conn = match connect(path) {
        Ok(conn) => match health(&conn) {
            Ok(Health::Healthy) => conn,
            Ok(Health::Corrupt) => recover_with_fs(path, Some(conn), &NativeFs)?,
            Err(err) if confirmed_corruption(&err) => recover_with_fs(path, Some(conn), &NativeFs)?,
            Err(err) => return Err(err),
        },
        Err(err) if confirmed_corruption(&err) => recover_with_fs(path, None, &NativeFs)?,
        // Busy/locked/I/O errors are not evidence of corruption. In
        // particular, never turn a transient failure into destructive repair.
        Err(err) => return Err(err),
    };
    migrate(&mut conn)?;
    // On a fresh connection, 0x10002 asks SQLite to consider all tables even
    // before query history has accumulated on this connection.
    if let Err(error) = conn.execute_batch("PRAGMA optimize=0x10002") {
        // Planner statistics maintenance is opportunistic and should never
        // prevent an otherwise healthy account database from opening.
        tracing::debug!("SQLite PRAGMA optimize=0x10002 skipped: {error}");
    }
    // SQLite :memory: databases are scoped to one connection, so duplicate
    // readers would see an empty database. Keep them on the writer instead.
    let readers = if path == Path::new(":memory:") || conn.path().unwrap_or_default().is_empty() {
        None
    } else {
        Some([connect_reader(path)?, connect_reader(path)?])
    };
    Ok(wrap_db(conn, readers))
}

/// Opens a database for read-only counters. No CREATE flag, no WAL/journal
/// change and no migrations: a missing/corrupt file is an ordinary read error,
/// never a new empty database.
pub fn open_light(path: impl AsRef<Path>) -> rusqlite::Result<Db> {
    let conn = Connection::open_with_flags(path.as_ref(), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    conn.pragma_update(None, "cache_size", -128)?;
    conn.pragma_update(None, "busy_timeout", 5000)?;
    conn.pragma_update(None, "temp_store", "MEMORY")?;
    conn.set_prepared_statement_cache_capacity(4);
    Ok(wrap_db(conn, None))
}

fn connect_reader(path: &Path) -> rusqlite::Result<Connection> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    conn.pragma_update(None, "busy_timeout", 5000)?;
    conn.pragma_update(None, "cache_size", -192)?;
    conn.pragma_update(None, "temp_store", "MEMORY")?;
    conn.pragma_update(None, "query_only", true)?;
    conn.set_prepared_statement_cache_capacity(48);
    Ok(conn)
}

fn connect(path: &Path) -> rusqlite::Result<Connection> {
    let conn = Connection::open(path)?;
    // WAL keeps readers and the writer from blocking each other; NORMAL is
    // durable across app crashes, which is what matters for the auth key.
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    // Negative means KiB: cap the page cache at 1 MiB.
    conn.pragma_update(None, "cache_size", -1024)?;
    conn.pragma_update(None, "busy_timeout", 5000)?;
    // RAM wave 1: scratch pages stay in memory for responsive queries,
    // `journal_size_limit` caps retained WAL/journal file size at 4 MiB on
    // checkpoint/truncation, and mmap stays disabled at its default 0.
    conn.pragma_update(None, "temp_store", "MEMORY")?;
    conn.pragma_update(None, "journal_size_limit", 4194304)?;
    // The hot statement set (~196 sites) outgrew rusqlite's 64-entry cache;
    // 256 avoids LRU churn and re-preparation on every call.
    conn.set_prepared_statement_cache_capacity(256);
    Ok(conn)
}

/// RAM wave 1/2 (live pass): flushes idle prepared-statement caches and
/// releases SQLite's clean page-cache pages on the given LIVE connections.
/// Uses non-blocking `try_lock()` so active foreground queries are never
/// stalled by background maintenance. Best-effort and panic-free: a busy or
/// poisoned mutex or failed pragma is logged at debug and skipped. Callers
/// clone the `Db` handles out of the manager lock and release it BEFORE this
/// runs (lock order inner -> Db, never inverted).
pub fn shrink_dbs(dbs: &[Db]) {
    for db in dbs {
        db.shrink_idle_connections();
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Health {
    Healthy,
    Corrupt,
}

/// `quick_check` distinguishes a confirmed bad page from an inability to run
/// the check at all. Only the former may enter recovery.
fn health(conn: &Connection) -> rusqlite::Result<Health> {
    let mut statement = conn.prepare("PRAGMA quick_check")?;
    let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
    let results = rows.collect::<rusqlite::Result<Vec<_>>>()?;
    if !results.is_empty() && results.iter().all(|result| result == "ok") {
        Ok(Health::Healthy)
    } else {
        Ok(Health::Corrupt)
    }
}

/// Kept for the existing lightweight assertions; `open` itself uses `health`
/// so a transient error cannot be collapsed into `false` and trigger repair.
#[cfg(test)]
fn is_healthy(conn: &Connection) -> bool {
    health(conn).is_ok_and(|result| result == Health::Healthy)
}

fn confirmed_corruption(error: &rusqlite::Error) -> bool {
    match error {
        rusqlite::Error::SqliteFailure(error, _) => {
            matches!(
                error.code,
                ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase
            )
        }
        rusqlite::Error::SqlInputError { error, .. } => {
            matches!(
                error.code,
                ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase
            )
        }
        _ => false,
    }
}

fn sqlite_error(code: i32, message: impl Into<String>) -> rusqlite::Error {
    rusqlite::Error::SqliteFailure(rusqlite::ffi::Error::new(code), Some(message.into()))
}

fn io_error(context: &str, error: std::io::Error) -> rusqlite::Error {
    sqlite_error(rusqlite::ffi::SQLITE_IOERR, format!("{context}: {error}"))
}

trait RecoveryFs {
    fn copy_durable(&self, source: &Path, destination: &Path) -> std::io::Result<()>;
    fn rename(&self, source: &Path, destination: &Path) -> std::io::Result<()>;
    fn replace(&self, staged: &Path, target: &Path) -> std::io::Result<()>;
    fn remove_file(&self, path: &Path) -> std::io::Result<()>;
}

fn create_private_file(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

struct NativeFs;

impl RecoveryFs for NativeFs {
    fn copy_durable(&self, source: &Path, destination: &Path) -> std::io::Result<()> {
        let mut input = std::fs::File::open(source)?;
        let mut output = create_private_file(destination)?;
        std::io::copy(&mut input, &mut output)?;
        output.sync_all()
    }

    fn rename(&self, source: &Path, destination: &Path) -> std::io::Result<()> {
        std::fs::rename(source, destination)
    }

    #[cfg(not(windows))]
    fn replace(&self, staged: &Path, target: &Path) -> std::io::Result<()> {
        std::fs::rename(staged, target)
    }

    #[cfg(windows)]
    fn replace(&self, staged: &Path, target: &Path) -> std::io::Result<()> {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{
            MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW,
        };
        let staged: Vec<u16> = staged.as_os_str().encode_wide().chain(Some(0)).collect();
        let target: Vec<u16> = target.as_os_str().encode_wide().chain(Some(0)).collect();
        // SAFETY: both UTF-16 buffers are NUL-terminated and live for the call;
        // no pointer is retained by Win32.
        let result = unsafe {
            MoveFileExW(
                staged.as_ptr(),
                target.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if result == 0 {
            Err(std::io::Error::last_os_error())
        } else {
            Ok(())
        }
    }

    fn remove_file(&self, path: &Path) -> std::io::Result<()> {
        std::fs::remove_file(path)
    }
}

fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

static RECOVERY_SEQUENCE: AtomicU64 = AtomicU64::new(0);

fn unique_sidecar(path: &Path, label: &str) -> PathBuf {
    let sequence = RECOVERY_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_nanos());
    sidecar(
        path,
        &format!(".{label}-{}-{nanos}-{sequence}", std::process::id()),
    )
}

struct DurableBackup {
    main: PathBuf,
}

/// Copies the main DB and every present WAL sidecar BEFORE any source change.
/// `create_new` plus sync_all makes overwrites and silent best-effort backups
/// impossible. A failed copy is fatal and the caller still owns an untouched
/// original database.
fn durable_backup(path: &Path, fs: &dyn RecoveryFs) -> rusqlite::Result<DurableBackup> {
    let mut main = sidecar(path, ".damaged");
    for index in 0.. {
        if main.is_dir() {
            return Err(io_error(
                "database backup destination is a directory",
                std::io::Error::new(
                    std::io::ErrorKind::AlreadyExists,
                    main.display().to_string(),
                ),
            ));
        }
        if !main.exists() {
            break;
        }
        main = sidecar(path, &format!(".damaged-{}", index + 1));
    }
    fs.copy_durable(path, &main)
        .map_err(|error| io_error("could not back up the database", error))?;
    for suffix in ["-wal", "-shm"] {
        let source = sidecar(path, suffix);
        if source.exists() {
            fs.copy_durable(&source, &sidecar(&main, suffix))
                .map_err(|error| io_error("could not back up a database sidecar", error))?;
        }
    }
    sync_parent(path)?;
    Ok(DurableBackup { main })
}

#[cfg(not(windows))]
fn sync_parent(path: &Path) -> rusqlite::Result<()> {
    if let Some(parent) = path.parent() {
        let parent = if parent.as_os_str().is_empty() {
            Path::new(".")
        } else {
            parent
        };
        std::fs::File::open(parent)
            .and_then(|directory| directory.sync_all())
            .map_err(|error| io_error("could not sync the database directory", error))?;
    }
    Ok(())
}

#[cfg(windows)]
fn sync_parent(_path: &Path) -> rusqlite::Result<()> {
    Ok(())
}

/// Session/auth state plus every durable local-only capability. Live messages
/// are refetchable, but deleted/preserved rows are not; dialogs are retained
/// because older schemas carry removed/ghost/local-pin state only in that row.
const SALVAGE_QUERIES: [(&str, &str); 23] = [
    ("dc_home", "SELECT * FROM dc_home"),
    ("dc_option", "SELECT * FROM dc_option"),
    ("peer_info", "SELECT * FROM peer_info"),
    ("update_state", "SELECT * FROM update_state"),
    ("channel_state", "SELECT * FROM channel_state"),
    ("dialogs", "SELECT * FROM dialogs"),
    (
        "messages",
        "SELECT * FROM messages WHERE deleted = 1 OR media_path IS NOT NULL",
    ),
    (
        "messages",
        "SELECT * FROM messages WHERE peer_id IN (SELECT d.peer_id FROM dialogs AS d WHERE d.removed = 1) AND deleted = 0 AND media_path IS NULL",
    ),
    ("edited_message", "SELECT * FROM edited_message"),
    ("message_tombstones", "SELECT * FROM message_tombstones"),
    ("read_receipts", "SELECT * FROM read_receipts"),
    ("outbox_watermarks", "SELECT * FROM outbox_watermarks"),
    ("last_seen", "SELECT * FROM last_seen"),
    ("ghost_exceptions", "SELECT * FROM ghost_exceptions"),
    (
        "ghost_typing_exceptions",
        "SELECT * FROM ghost_typing_exceptions",
    ),
    ("ghost_read_peers", "SELECT * FROM ghost_read_peers"),
    ("local_pins", "SELECT * FROM local_pins"),
    ("local_message_pins", "SELECT * FROM local_message_pins"),
    ("local_channels", "SELECT * FROM local_channels"),
    ("local_channel_unread", "SELECT * FROM local_channel_unread"),
    ("peer_purge_holds", "SELECT * FROM peer_purge_holds"),
    ("outgoing_queue", "SELECT * FROM outgoing_queue"),
    ("peer_export_policy", "SELECT * FROM peer_export_policy"),
];

fn corrupt_source(error: &rusqlite::Error) -> bool {
    matches!(
        error.sqlite_error_code(),
        Some(rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase)
    )
}

fn missing_schema_item(error: &rusqlite::Error, prefix: &str) -> bool {
    match error {
        rusqlite::Error::SqliteFailure(code, Some(message)) => {
            code.extended_code == rusqlite::ffi::SQLITE_ERROR && message.starts_with(prefix)
        }
        rusqlite::Error::SqlInputError { error, msg, .. } => {
            error.extended_code == rusqlite::ffi::SQLITE_ERROR && msg.starts_with(prefix)
        }
        _ => false,
    }
}

const FILL_DIALOG_ORIGIN: &str = "UPDATE dialogs SET (last_sender_id, last_reply_to_id) = (
    SELECT sender_id, reply_to_id FROM messages
    WHERE peer_id = dialogs.peer_id AND id = dialogs.last_id
) WHERE last_id > 0;";
const FILL_MUTE_UNTIL: &str =
    "UPDATE dialogs SET mute_until = 2147483647 WHERE muted = 1 AND mute_until = 0;";
const FILL_SERVER_PIN: &str =
    "UPDATE dialogs SET server_pinned = 1 WHERE pinned = 1 AND local_pin_order = 0;";
const FILL_CHANNEL_SYNCED: &str =
    "UPDATE local_channels SET initial_synced = 1 WHERE last_msg_id > 0;";

fn quoted_columns(columns: &[String]) -> String {
    columns
        .iter()
        .map(|column| format!("\"{}\"", column.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(", ")
}

/// Streams readable rows from `source` directly into `target` inside a single
/// transaction without buffering the database in memory. Missing tables/columns
/// (older schemas) and corrupt pages on `source` stop only the affected table
/// and preserve the readable prefix; any write/commit error on `target` is
/// fatal and rolls back the entire staged generation.
fn salvage_into(source: &Connection, target: &mut Connection) -> rusqlite::Result<()> {
    let tx = target.transaction()?;
    // Recovery creates the current schema before copying rows. Repeat the
    // data portions of older migrations only for absent source columns.
    let mut backfills = Vec::new();
    let mut repair_dialog_previews = false;
    let mut repair_channel_previews = false;
    let mut row_buf: Vec<rusqlite::types::Value> = Vec::new();
    for (table, query) in SALVAGE_QUERIES {
        let mut read_stmt = match source.prepare(query) {
            Ok(stmt) => stmt,
            Err(error)
                if corrupt_source(&error)
                    || missing_schema_item(&error, "no such table: ")
                    || missing_schema_item(&error, "no such column: ") =>
            {
                continue;
            }
            Err(error) => return Err(error),
        };
        let column_count = read_stmt.column_count();
        if column_count == 0 {
            continue;
        }
        let columns: Vec<String> = read_stmt.column_names().map(str::to_owned).collect();
        let mut rows = match read_stmt.query([]) {
            Ok(rows) => rows,
            Err(error) if corrupt_source(&error) => continue,
            Err(error) => return Err(error),
        };
        let missing = |name: &str| !columns.iter().any(|col| col == name);
        if table == "dialogs" {
            repair_dialog_previews = !missing("last_text") && missing("preview_unverified");
            if !missing("last_id") && missing("last_sender_id") && missing("last_reply_to_id") {
                backfills.push(FILL_DIALOG_ORIGIN);
            }
            if !missing("muted") && missing("mute_until") {
                backfills.push(FILL_MUTE_UNTIL);
            }
            if !missing("pinned") && missing("server_pinned") {
                backfills.push(FILL_SERVER_PIN);
            }
        } else if table == "local_channels" {
            repair_channel_previews = !missing("last_text") && missing("preview_unverified");
            if !missing("last_msg_id") && missing("initial_synced") {
                backfills.push(FILL_CHANNEL_SYNCED);
            }
        }
        let quoted = quoted_columns(&columns);
        let marks = vec!["?"; column_count].join(", ");
        let sql = format!("INSERT OR REPLACE INTO {table} ({quoted}) VALUES ({marks})");
        let mut insert_stmt: Option<rusqlite::Statement<'_>> = None;
        let mut count = 0usize;
        // Stream row by row: a corrupt page fails ONE row, not the whole table
        // (N-03). Every row read before the bad page is kept. The cursor cannot
        // be trusted past a corrupt page, so the readable prefix is this
        // table's entire salvage; the rest stays in the durable backup.
        loop {
            match rows.next() {
                Ok(Some(row)) => {
                    row_buf.clear();
                    let mut row_ok = true;
                    for index in 0..column_count {
                        match row.get_ref(index)? {
                            rusqlite::types::ValueRef::Null => {
                                row_buf.push(rusqlite::types::Value::Null);
                            }
                            rusqlite::types::ValueRef::Integer(v) => {
                                row_buf.push(rusqlite::types::Value::Integer(v));
                            }
                            rusqlite::types::ValueRef::Real(v) => {
                                row_buf.push(rusqlite::types::Value::Real(v));
                            }
                            rusqlite::types::ValueRef::Blob(bytes) => {
                                row_buf.push(rusqlite::types::Value::Blob(bytes.to_vec()));
                            }
                            rusqlite::types::ValueRef::Text(bytes) => {
                                let Ok(text) = std::str::from_utf8(bytes) else {
                                    tracing::warn!(
                                        "skipping one {table} row during salvage: invalid UTF-8"
                                    );
                                    row_ok = false;
                                    break;
                                };
                                row_buf.push(rusqlite::types::Value::Text(text.to_owned()));
                            }
                        }
                    }
                    if !row_ok {
                        // A bad text value is local to this row. SQLite still
                        // has a valid cursor for the rest of the table.
                        continue;
                    }
                    let stmt = match insert_stmt.as_mut() {
                        Some(stmt) => stmt,
                        None => insert_stmt.insert(tx.prepare(&sql)?),
                    };
                    stmt.execute(rusqlite::params_from_iter(row_buf.iter()))?;
                    count += 1;
                }
                Ok(None) => break,
                Err(err) if !corrupt_source(&err) => return Err(err),
                Err(err) => {
                    tracing::warn!("salvage of {table} stopped after {count} readable rows: {err}");
                    break;
                }
            }
        }
    }
    // Dialog origins depend on messages, which are copied after dialogs.
    for sql in backfills {
        tx.execute_batch(sql)?;
    }
    // Legacy preview rows arrive after the target's normal migration; only
    // repair tables that did not have explicit v53 privacy metadata.
    chats::migrate_legacy_spoiler_previews(&tx, repair_dialog_previews, repair_channel_previews)?;
    tx.commit()
}

/// Appends a line to `project_alpha.log` next to the database. Rare events only.
fn log(db_path: &Path, line: &str) {
    use std::io::Write;
    let file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(db_path.with_file_name("project_alpha.log"));
    if let Ok(mut file) = file {
        let seconds = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_secs());
        let _ = writeln!(file, "{seconds} {line}");
    }
}

fn install_staged(path: &Path, staged_path: &Path, fs: &dyn RecoveryFs) -> rusqlite::Result<()> {
    let mut moved_sidecars = Vec::new();
    for suffix in ["-wal", "-shm"] {
        let source = sidecar(path, suffix);
        if !source.exists() {
            continue;
        }
        let aside = unique_sidecar(&source, "recovery-old");
        match fs.rename(&source, &aside) {
            Ok(()) => moved_sidecars.push((source, aside)),
            Err(error) => {
                for (source, aside) in moved_sidecars.iter().rev() {
                    let _ = fs.rename(aside, source);
                }
                return Err(io_error("could not set aside the old WAL", error));
            }
        }
    }
    if let Err(error) = fs.replace(staged_path, path) {
        for (source, aside) in moved_sidecars.iter().rev() {
            let _ = fs.rename(aside, source);
        }
        return Err(io_error("could not atomically replace the database", error));
    }
    for (_, aside) in moved_sidecars {
        let _ = fs.remove_file(&aside);
    }
    sync_parent(path)?;
    Ok(())
}

fn recover_with_fs(
    path: &Path,
    broken: Option<Connection>,
    fs: &dyn RecoveryFs,
) -> rusqlite::Result<Connection> {
    let backup = durable_backup(path, fs)?;
    // Backup deliberately precedes salvage: even a panic/error while reading
    // corrupt pages cannot leave the only copy without a recovery point.
    struct StagedCleanupGuard<'a> {
        staged_path: &'a Path,
        fs: &'a dyn RecoveryFs,
        armed: bool,
    }
    impl Drop for StagedCleanupGuard<'_> {
        fn drop(&mut self) {
            if !self.armed {
                return;
            }
            let _ = self.fs.remove_file(self.staged_path);
            for suffix in ["-wal", "-shm"] {
                let _ = self.fs.remove_file(&sidecar(self.staged_path, suffix));
            }
        }
    }

    let staged_path = unique_sidecar(path, "recovery-staged");
    #[cfg(unix)]
    create_private_file(&staged_path)
        .map_err(|error| io_error("could not create the recovery database", error))?;
    let mut cleanup = StagedCleanupGuard {
        staged_path: &staged_path,
        fs,
        armed: true,
    };
    let mut staged = connect(&staged_path)?;
    migrate(&mut staged)?;
    {
        // A configuration failure (for example, the WAL pragma) says nothing
        // about whether individual tables are readable. The raw connection
        // changes no journal mode and drops here, before staged replacement;
        // only confirmed corruption falls back to an empty salvage set.
        let ro = if broken.is_none() {
            match Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY) {
                Ok(source) => Some(source),
                Err(error) if corrupt_source(&error) => None,
                Err(error) => return Err(error),
            }
        } else {
            None
        };
        if let Some(source) = broken.as_ref().or(ro.as_ref()) {
            salvage_into(source, &mut staged)?;
        }
    }
    drop(broken);
    // The v24 backfill ran during migrate, before the salvaged dialog rows
    // existed: repeat it now so a recovered database keeps its ghost-read
    // markers and device-only pins (idempotent).
    staged.execute_batch(
        "INSERT OR IGNORE INTO ghost_read_peers
            SELECT peer_id FROM dialogs WHERE ghost_read = 1;
         INSERT OR IGNORE INTO local_pins
            SELECT peer_id, local_pin_order FROM dialogs WHERE local_pin_order > 0;",
    )?;
    staged.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;")?;
    if health(&staged)? != Health::Healthy {
        return Err(sqlite_error(
            rusqlite::ffi::SQLITE_CORRUPT,
            "staged recovery database failed its health check",
        ));
    }
    drop(staged);
    install_staged(path, &staged_path, fs)?;
    cleanup.armed = false;
    let conn = connect(path)?;
    if health(&conn)? != Health::Healthy {
        return Err(sqlite_error(
            rusqlite::ffi::SQLITE_CORRUPT,
            "replacement database failed its health check",
        ));
    }
    log(
        path,
        &format!(
            "rebuilt from staged recovery; backup: {}",
            backup.main.display()
        ),
    );
    Ok(conn)
}

/// Runs any pending schema migrations on an already-open read-write SQLite
/// connection (used when opening a sleeping slot without creating a new file).
pub fn ensure_migrated(conn: &mut Connection) -> rusqlite::Result<()> {
    migrate(conn)
}

fn migrate(conn: &mut Connection) -> rusqlite::Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version >= SCHEMA_VERSION {
        return Ok(());
    }

    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let version: i64 = tx.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version >= SCHEMA_VERSION {
        return Ok(());
    }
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
        tx.execute_batch("ALTER TABLE dialogs ADD COLUMN removed INTEGER NOT NULL DEFAULT 0;")?;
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
        tx.execute_batch("ALTER TABLE dialogs ADD COLUMN ghost_read INTEGER NOT NULL DEFAULT 0;")?;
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
    if version < 25 {
        // Server-salt persistence: the salt and time offset proven by a
        // connection are bound to its auth_key, so a reconnect can reuse them
        // and skip the bad-salt round trip. One row per DC; the stored auth_key
        // is compared on load, so a new key never inherits an old key's salt.
        // Best-effort cache: losing it only costs one self-healing cycle.
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS dc_salt (
                dc_id INTEGER NOT NULL,
                auth_key BLOB NOT NULL,
                salt INTEGER NOT NULL,
                time_offset INTEGER NOT NULL,
                PRIMARY KEY (dc_id));",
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
        if version < 26 {
            if !columns.iter().any(|name| name == "comments") {
                tx.execute_batch(
                    "ALTER TABLE messages ADD COLUMN comments INTEGER NOT NULL DEFAULT 0;",
                )?;
            }
            if !columns.iter().any(|name| name == "replies_count") {
                tx.execute_batch(
                    "ALTER TABLE messages ADD COLUMN replies_count INTEGER NOT NULL DEFAULT 0;",
                )?;
            }
            if !columns.iter().any(|name| name == "invert_media") {
                tx.execute_batch(
                    "ALTER TABLE messages ADD COLUMN invert_media INTEGER NOT NULL DEFAULT 0;",
                )?;
            }
        }
        if !columns.iter().any(|name| name == "forwards") {
            tx.execute_batch(
                "ALTER TABLE messages ADD COLUMN forwards INTEGER NOT NULL DEFAULT 0;",
            )?;
        }
        if !columns.iter().any(|name| name == "reply_markup_json") {
            tx.execute_batch("ALTER TABLE messages ADD COLUMN reply_markup_json TEXT;")?;
        }
    }
    if version < 27 {
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS local_channels (
                peer_id INTEGER PRIMARY KEY,
                access_hash INTEGER NOT NULL,
                username TEXT NOT NULL,
                title TEXT NOT NULL,
                photo_id INTEGER,
                last_msg_id INTEGER NOT NULL DEFAULT 0,
                unread_count INTEGER NOT NULL DEFAULT 0,
                last_text TEXT NOT NULL DEFAULT '',
                last_date INTEGER NOT NULL DEFAULT 0,
                added_at INTEGER NOT NULL
            );",
        )?;
    }
    if version < 28 {
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS local_message_pins (
                peer_id INTEGER NOT NULL,
                message_id INTEGER NOT NULL CHECK (message_id > 0),
                pinned_at INTEGER NOT NULL,
                PRIMARY KEY (peer_id, message_id)
            ) WITHOUT ROWID;
            CREATE INDEX IF NOT EXISTS local_message_pins_order
                ON local_message_pins(peer_id, pinned_at DESC, message_id DESC);",
        )?;
    }
    if version < 29 {
        tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS messages_by_sender_date
                ON messages(sender_id, date DESC) WHERE sender_id IS NOT NULL;
             CREATE INDEX IF NOT EXISTS messages_live_by_peer
                ON messages(peer_id, id) WHERE deleted = 0;
             CREATE INDEX IF NOT EXISTS local_message_pins_by_msg
                ON local_message_pins(message_id, peer_id);",
        )?;
    }
    if version < 31 {
        tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS messages_feed_order
                ON messages(date DESC, id DESC, peer_id DESC) WHERE deleted = 0;",
        )?;
    }
    if version < 32 {
        tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS messages_live_authors
                ON messages(peer_id, sender_id, date DESC)
                WHERE sender_id IS NOT NULL AND sender_id > 0 AND deleted = 0;",
        )?;
    }
    if version < 33 {
        let has_rich_content: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('messages') WHERE name = 'rich_content_json')",
            [],
            |row| row.get(0),
        )?;
        if !has_rich_content {
            tx.execute_batch("ALTER TABLE messages ADD COLUMN rich_content_json TEXT;")?;
        }
    }
    if version < 34 {
        let needs_origin: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'dialogs')
                AND NOT EXISTS(SELECT 1 FROM pragma_table_info('dialogs') WHERE name = 'last_sender_id')",
            [],
            |row| row.get(0),
        )?;
        if needs_origin {
            tx.execute_batch(
                "ALTER TABLE dialogs ADD COLUMN last_sender_id INTEGER;
                 ALTER TABLE dialogs ADD COLUMN last_reply_to_id INTEGER;",
            )?;
            tx.execute_batch(FILL_DIALOG_ORIGIN)?;
        }
    }
    if version < 35 {
        let has_export_policy: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('messages') WHERE name = 'export_protected')",
            [],
            |row| row.get(0),
        )?;
        if !has_export_policy {
            tx.execute_batch("ALTER TABLE messages ADD COLUMN export_protected INTEGER;")?;
        }
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS peer_export_policy (
                 peer_id INTEGER PRIMARY KEY,
                 protected INTEGER NOT NULL
             );",
        )?;
    }
    if version < 36 {
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS outgoing_queue (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 peer_id INTEGER NOT NULL,
                 topic_id INTEGER,
                 reply_to INTEGER,
                 random_ids TEXT NOT NULL,
                 payload TEXT NOT NULL,
                 next_try INTEGER NOT NULL,
                 attempt INTEGER NOT NULL DEFAULT 0,
                 error TEXT
             );
             CREATE INDEX IF NOT EXISTS outgoing_queue_peer ON outgoing_queue(peer_id, topic_id, id);",
        )?;
    }
    if version < 37 {
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS translations_cache (
                 peer_id INTEGER NOT NULL,
                 message_id INTEGER NOT NULL,
                 target_lang TEXT NOT NULL,
                 provider TEXT NOT NULL,
                 text TEXT NOT NULL,
                 entities TEXT NOT NULL DEFAULT '[]',
                 created_at INTEGER NOT NULL,
                 PRIMARY KEY (peer_id, message_id, target_lang, provider)
             );",
        )?;
    }
    if version < 38 {
        let has_topic_id: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('messages') WHERE name = 'topic_id')",
            [],
            |row| row.get(0),
        )?;
        if !has_topic_id {
            tx.execute_batch("ALTER TABLE messages ADD COLUMN topic_id INTEGER;")?;
        }
        tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS messages_peer_topic_id ON messages(peer_id, topic_id, id);",
        )?;
    }
    if version < 39 {
        let has_head: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('local_channels') WHERE name = 'catchup_head_id')",
            [],
            |row| row.get(0),
        )?;
        if !has_head {
            tx.execute_batch(
                "ALTER TABLE local_channels ADD COLUMN catchup_head_id INTEGER NOT NULL DEFAULT 0;",
            )?;
        }
        let has_floor: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('local_channels') WHERE name = 'catchup_floor_id')",
            [],
            |row| row.get(0),
        )?;
        if !has_floor {
            tx.execute_batch(
                "ALTER TABLE local_channels ADD COLUMN catchup_floor_id INTEGER NOT NULL DEFAULT 0;",
            )?;
        }
    }
    if version < 40 {
        let has_edit_date: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('messages') WHERE name = 'edit_date')",
            [],
            |row| row.get(0),
        )?;
        if !has_edit_date {
            tx.execute_batch("ALTER TABLE messages ADD COLUMN edit_date INTEGER;")?;
        }
        let has_local_rev: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('messages') WHERE name = 'local_rev')",
            [],
            |row| row.get(0),
        )?;
        if !has_local_rev {
            tx.execute_batch(
                "ALTER TABLE messages ADD COLUMN local_rev INTEGER NOT NULL DEFAULT 0;",
            )?;
        }
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS message_tombstones (
                 peer_id INTEGER NOT NULL,
                 message_id INTEGER NOT NULL,
                 deleted_at INTEGER NOT NULL,
                 PRIMARY KEY (peer_id, message_id)
             ) WITHOUT ROWID;",
        )?;
    }
    if version < 41 {
        let has_dialogs: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'dialogs')",
            [],
            |row| row.get(0),
        )?;
        if has_dialogs {
            let dialog_cols: Vec<String> = {
                let mut stmt = tx.prepare("PRAGMA table_info(dialogs)")?;
                stmt.query_map([], |row| row.get::<_, String>(1))?
                    .collect::<rusqlite::Result<_>>()?
            };
            if !dialog_cols.iter().any(|c| c == "unread_mark") {
                tx.execute_batch(
                    "ALTER TABLE dialogs ADD COLUMN unread_mark INTEGER NOT NULL DEFAULT 0;",
                )?;
            }
            if !dialog_cols.iter().any(|c| c == "read_inbox_max_id") {
                tx.execute_batch(
                    "ALTER TABLE dialogs ADD COLUMN read_inbox_max_id INTEGER NOT NULL DEFAULT 0;",
                )?;
            }
            if !dialog_cols.iter().any(|c| c == "live_rev") {
                tx.execute_batch(
                    "ALTER TABLE dialogs ADD COLUMN live_rev INTEGER NOT NULL DEFAULT 0;",
                )?;
            }
            if !dialog_cols.iter().any(|c| c == "mute_until") {
                tx.execute_batch(
                    "ALTER TABLE dialogs ADD COLUMN mute_until INTEGER NOT NULL DEFAULT 0;",
                )?;
                tx.execute_batch(FILL_MUTE_UNTIL)?;
            }
            if !dialog_cols.iter().any(|c| c == "server_pinned") {
                tx.execute_batch(
                    "ALTER TABLE dialogs ADD COLUMN server_pinned INTEGER NOT NULL DEFAULT 0;",
                )?;
                tx.execute_batch(FILL_SERVER_PIN)?;
            }
            if !dialog_cols.iter().any(|c| c == "server_pin_order") {
                tx.execute_batch(
                    "ALTER TABLE dialogs ADD COLUMN server_pin_order INTEGER NOT NULL DEFAULT 0;",
                )?;
            }
        }
        let has_local_channels: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'local_channels')",
            [],
            |row| row.get(0),
        )?;
        if has_local_channels {
            let has_initial_synced: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('local_channels') WHERE name = 'initial_synced')",
                [],
                |row| row.get(0),
            )?;
            if !has_initial_synced {
                tx.execute_batch(
                    "ALTER TABLE local_channels ADD COLUMN initial_synced INTEGER NOT NULL DEFAULT 0;",
                )?;
                tx.execute_batch(FILL_CHANNEL_SYNCED)?;
            }
        }
    }
    if version < 42 {
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS peer_purge_holds (
                 peer_id INTEGER PRIMARY KEY,
                 state TEXT NOT NULL
             ) WITHOUT ROWID;",
        )?;
    }
    if version < 43 {
        // An account-wide Telegram delete has no peer. The composite primary
        // key starts with peer_id and would scan the full tombstone history.
        tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS tombstones_by_message_id ON message_tombstones(message_id);",
        )?;
    }
    if version < 44 {
        let has_choice: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('message_tombstones') WHERE name = 'keep_locally')",
            [], |row| row.get(0),
        )?;
        if !has_choice {
            // All pre-v44 tombstones are hard deletes. Never turn them into copies.
            tx.execute_batch("ALTER TABLE message_tombstones ADD COLUMN keep_locally INTEGER NOT NULL DEFAULT 0;")?;
        }
    }
    if version < 45 {
        // A partial refresh can deliver older posts after the head is read.
        // Do not invent IDs for pre-v45 counts, which had no per-post data.
        // Index both outbox probes. The expression must match the scheduler's
        // normalization of NULL and the explicit General topic exactly.
        use crate::forum::GENERAL_TOPIC;
        tx.execute_batch(&format!(
            "CREATE TABLE IF NOT EXISTS local_channel_unread (
                 peer_id INTEGER NOT NULL,
                 message_id INTEGER NOT NULL,
                 PRIMARY KEY (peer_id, message_id)
             ) WITHOUT ROWID;
             CREATE INDEX IF NOT EXISTS outgoing_queue_holds
                 ON outgoing_queue(peer_id, error) WHERE error IS NOT NULL;
             CREATE INDEX IF NOT EXISTS outgoing_queue_heads
                 ON outgoing_queue(peer_id, COALESCE(topic_id, {GENERAL_TOPIC}), id) WHERE error IS NULL;",
        ))?;
    }
    if version < 46 {
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS auto_mute_state (
                 id INTEGER PRIMARY KEY CHECK (id = 1),
                 ready INTEGER NOT NULL DEFAULT 0,
                 enabled INTEGER NOT NULL DEFAULT 0,
                 retry_at INTEGER NOT NULL DEFAULT 0
             );
             INSERT OR IGNORE INTO auto_mute_state(id) VALUES (1);
             CREATE TABLE IF NOT EXISTS auto_mute_peers (
                 peer_id INTEGER PRIMARY KEY,
                 pending INTEGER NOT NULL DEFAULT 0,
                 attempts INTEGER NOT NULL DEFAULT 0,
                 retry_at INTEGER NOT NULL DEFAULT 0
             ) WITHOUT ROWID;
             CREATE INDEX IF NOT EXISTS auto_mute_pending
                 ON auto_mute_peers(retry_at, peer_id) WHERE pending = 1;",
        )?;
    }
    if version < 47 {
        tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS translations_cache_created_at
                 ON translations_cache(created_at);
             CREATE INDEX IF NOT EXISTS messages_live_by_peer_date
                 ON messages(peer_id, date DESC, id DESC) WHERE deleted = 0;",
        )?;
    }
    if version < 48 {
        for (column, definition) in [
            ("service_json", "service_json TEXT"),
            ("media_spoiler", "media_spoiler INTEGER NOT NULL DEFAULT 0"),
        ] {
            let exists: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('messages') WHERE name = ?1)",
                [column],
                |row| row.get(0),
            )?;
            if !exists {
                tx.execute_batch(&format!("ALTER TABLE messages ADD COLUMN {definition};"))?;
            }
        }
    }
    if version < 49 {
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('edited_message') WHERE name = 'media_json')",
            [], |row| row.get(0),
        )?;
        if !exists {
            tx.execute_batch("ALTER TABLE edited_message ADD COLUMN media_json TEXT;")?;
        }
    }
    if version < 50 {
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('messages') WHERE name = 'media_identity')",
            [],
            |row| row.get(0),
        )?;
        if !exists {
            tx.execute_batch("ALTER TABLE messages ADD COLUMN media_identity TEXT;")?;
        }
    }
    if version < 51 {
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('local_channels') WHERE name = 'subscription_id')",
            [],
            |row| row.get(0),
        )?;
        if !exists {
            tx.execute_batch(
                "ALTER TABLE local_channels ADD COLUMN subscription_id BLOB NOT NULL DEFAULT X'';",
            )?;
        }
    }
    if version < 52 {
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('messages') WHERE name = 'todo_json')",
            [],
            |row| row.get(0),
        )?;
        if !exists {
            tx.execute_batch("ALTER TABLE messages ADD COLUMN todo_json TEXT;")?;
        }
    }
    if version < 53 {
        let mut has_dialogs = false;
        let mut has_channels = false;
        for (table, flag) in [
            ("dialogs", &mut has_dialogs),
            ("local_channels", &mut has_channels),
        ] {
            let table_exists: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
                [table],
                |row| row.get(0),
            )?;
            if !table_exists {
                continue;
            }
            let has_last_text: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name = 'last_text')",
                [table],
                |row| row.get(0),
            )?;
            *flag = has_last_text;
            let exists: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name = 'preview_unverified')",
                [table], |row| row.get(0),
            )?;
            if !exists {
                tx.execute_batch(&format!(
                    "ALTER TABLE {table} ADD COLUMN preview_unverified INTEGER NOT NULL DEFAULT 0;"
                ))?;
            }
        }
        chats::migrate_legacy_spoiler_previews(&tx, has_dialogs, has_channels)?;
    }
    if version < 54 {
        // Snapshot watermarks with no dialog row must survive restart without
        // masquerading as a time-stamped live read receipt.
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS outbox_watermarks (
                peer_id INTEGER NOT NULL PRIMARY KEY,
                max_id INTEGER NOT NULL);",
        )?;
    }
    if version < 55 {
        // Keep the chronological index for history/pruning. MAX(max_id) per
        // peer needs a separate covering index; max_id need not track time.
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS read_receipts (
                peer_id INTEGER NOT NULL,
                max_id INTEGER NOT NULL,
                at INTEGER NOT NULL);
             CREATE INDEX IF NOT EXISTS receipts_by_peer ON read_receipts(peer_id, at);
             CREATE INDEX IF NOT EXISTS receipts_by_peer_max ON read_receipts(peer_id, max_id);",
        )?;
    }
    // PRAGMA arguments cannot be bound; the value is a constant, not user input.
    tx.execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION}"))?;
    tx.commit()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn db_blocking_work_is_bounded_by_account_slots() {
        let db = open(":memory:").unwrap();
        let held = Arc::clone(&db.blocking_slots)
            .acquire_many_owned(DB_BLOCKING_SLOTS as u32)
            .await
            .unwrap();
        let queued = tokio::spawn({
            let db = Arc::clone(&db);
            async move { run_db_blocking(db.as_ref(), || Ok::<_, crate::error::UiError>(42)).await }
        });

        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        assert!(
            !queued.is_finished(),
            "database work must wait for an available blocking slot"
        );
        drop(held);
        assert_eq!(queued.await.unwrap().unwrap(), 42);
    }

    #[test]
    fn read_pool_uses_read_only_wal_snapshots_without_blocking_writer() {
        let dir = std::env::temp_dir().join(format!(
            "project_alpha-read-pool-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("project_alpha.db");
        let db = open(&path).unwrap();
        {
            let writer = db.lock().unwrap();
            writer
                .execute_batch("CREATE TABLE read_pool_probe (value INTEGER);")
                .unwrap();
            writer
                .execute("INSERT INTO read_pool_probe VALUES (1)", [])
                .unwrap();
        }

        assert_eq!(db.readers.as_ref().unwrap().len(), READER_COUNT);
        let (query_only, temp_store, write_rejected) = db
            .with_read(|conn| {
                let query_only: i64 = conn.query_row("PRAGMA query_only", [], |row| row.get(0))?;
                let temp_store: i64 = conn.query_row("PRAGMA temp_store", [], |row| row.get(0))?;
                let write_rejected = conn
                    .execute("INSERT INTO read_pool_probe VALUES (99)", [])
                    .is_err();
                Ok((query_only, temp_store, write_rejected))
            })
            .unwrap();
        assert_eq!(query_only, 1, "readers must enforce query_only");
        assert_eq!(temp_store, 2, "readers should keep temporary tables in memory");
        assert!(write_rejected, "readers must reject accidental writes");

        let (snapshot_started_tx, snapshot_started_rx) = std::sync::mpsc::channel();
        let (resume_tx, resume_rx) = std::sync::mpsc::channel();
        let read_db = Arc::clone(&db);
        let read_task = std::thread::spawn(move || {
            read_db.with_read(|conn| {
                let before: i64 =
                    conn.query_row("SELECT count(*) FROM read_pool_probe", [], |row| row.get(0))?;
                snapshot_started_tx
                    .send(())
                    .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
                resume_rx
                    .recv_timeout(std::time::Duration::from_secs(5))
                    .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
                let after: i64 =
                    conn.query_row("SELECT count(*) FROM read_pool_probe", [], |row| row.get(0))?;
                Ok((before, after))
            })
        });

        snapshot_started_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("reader must establish its snapshot");
        {
            let writer = db.lock().unwrap();
            writer
                .execute("INSERT INTO read_pool_probe VALUES (2)", [])
                .expect("WAL writer must commit while a read snapshot is active");
        }
        resume_tx.send(()).unwrap();
        let (before, after) = read_task.join().unwrap().unwrap();
        assert_eq!(
            (before, after),
            (1, 1),
            "one read closure keeps one snapshot"
        );
        let latest: i64 = db
            .with_read(|conn| {
                conn.query_row("SELECT count(*) FROM read_pool_probe", [], |row| row.get(0))
            })
            .unwrap();
        assert_eq!(latest, 2, "a new read sees the committed writer change");

        drop(db);
        std::fs::remove_dir_all(&dir).unwrap();
    }


    #[test]
    fn read_pool_runs_two_readers_concurrently() {
        let dir = std::env::temp_dir().join(format!(
            "project_alpha-read-pool-concurrent-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("project_alpha.db");
        let db = open(&path).unwrap();
        {
            let writer = db.lock().unwrap();
            writer
                .execute_batch("CREATE TABLE read_pool_probe (value INTEGER);")
                .unwrap();
            writer
                .execute("INSERT INTO read_pool_probe VALUES (1)", [])
                .unwrap();
        }

        let (first_entered_tx, first_entered_rx) = std::sync::mpsc::channel();
        let (second_entered_tx, second_entered_rx) = std::sync::mpsc::channel();
        let (release_first_tx, release_first_rx) = std::sync::mpsc::channel();
        let (release_second_tx, release_second_rx) = std::sync::mpsc::channel();

        let first_db = Arc::clone(&db);
        let first = std::thread::spawn(move || {
            first_db.with_read(|conn| {
                let value = conn.query_row("SELECT value FROM read_pool_probe", [], |row| {
                    row.get::<_, i64>(0)
                })?;
                first_entered_tx
                    .send(())
                    .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
                release_first_rx
                    .recv_timeout(std::time::Duration::from_secs(5))
                    .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
                Ok(value)
            })
        });

        let second_db = Arc::clone(&db);
        let second = std::thread::spawn(move || {
            second_db.with_read(|conn| {
                let value = conn.query_row("SELECT value FROM read_pool_probe", [], |row| {
                    row.get::<_, i64>(0)
                })?;
                second_entered_tx
                    .send(())
                    .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
                release_second_rx
                    .recv_timeout(std::time::Duration::from_secs(5))
                    .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
                Ok(value)
            })
        });

        let first_entered = first_entered_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .is_ok();
        let second_entered = second_entered_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .is_ok();
        release_first_tx.send(()).unwrap();
        release_second_tx.send(()).unwrap();

        assert!(first_entered, "first reader must acquire a connection");
        assert!(
            second_entered,
            "second reader must enter while the first read is still active"
        );
        assert_eq!(first.join().unwrap().unwrap(), 1);
        assert_eq!(second.join().unwrap().unwrap(), 1);

        drop(db);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn memory_database_read_falls_back_to_its_writer_connection() {
        let db = open(":memory:").unwrap();
        assert!(db.readers.is_none());
        db.lock()
            .unwrap()
            .execute_batch("CREATE TABLE memory_read_probe (value INTEGER); INSERT INTO memory_read_probe VALUES (7);")
            .unwrap();
        let value = db
            .with_read(|conn| {
                conn.query_row("SELECT value FROM memory_read_probe", [], |row| {
                    row.get::<_, i64>(0)
                })
            })
            .unwrap();
        assert_eq!(value, 7);
    }

    #[test]
    fn v55_receipt_max_migration_preserves_rows_and_uses_covering_index() {
        let db = open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        conn.execute_batch(
            "DROP INDEX receipts_by_peer_max;
             INSERT INTO read_receipts VALUES (7, 42, 100), (7, 12, 200), (8, 77, 99);
             PRAGMA user_version = 54;",
        ).unwrap();
        migrate(&mut conn).unwrap();
        migrate(&mut conn).unwrap();
        assert_eq!(chats::read_outbox_floor(&conn, 7).unwrap(), 42);
        assert_eq!(chats::read_outbox_floor(&conn, 8).unwrap(), 77);
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM read_receipts", [], |r| r.get(0)).unwrap();
        assert_eq!(count, 3);
        let plan: String = conn.query_row(
            "EXPLAIN QUERY PLAN SELECT MAX(max_id) FROM read_receipts WHERE peer_id = ?1",
            [7], |r| r.get(3),
        ).unwrap();
        assert!(plan.contains("COVERING INDEX receipts_by_peer_max"), "{plan}");
    }

    #[test]
    fn v54_outbox_watermark_migration_preserves_legacy_receipt_floor() {
        let db = open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        conn.execute_batch(
            "DROP TABLE outbox_watermarks;
             INSERT INTO read_receipts VALUES (7, 12, 100);
             PRAGMA user_version = 52;",
        ).unwrap();
        migrate(&mut conn).unwrap();
        assert_eq!(chats::read_outbox_floor(&conn, 7).unwrap(), 12);
        chats::set_read_outbox(&conn, 7, 5).unwrap();
        assert_eq!(chats::read_outbox_floor(&conn, 7).unwrap(), 12);
        assert!(chats::read_receipts(&conn, 8, 1).unwrap().is_empty());
        chats::set_read_outbox(&conn, 8, 9).unwrap();
        assert_eq!(chats::read_outbox_floor(&conn, 8).unwrap(), 9);
        assert!(chats::read_receipts(&conn, 8, 1).unwrap().is_empty());
    }

    #[test]
    fn v47_service_and_spoiler_migration_preserves_existing_messages_and_reopens() {
        let db = open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        conn.execute_batch(
            "ALTER TABLE messages DROP COLUMN service_json;
             ALTER TABLE messages DROP COLUMN media_spoiler;
             INSERT INTO messages
                (peer_id,id,sender_name,date,text,kind,outgoing,edited,image_w,image_h,file_name,file_size,playable,reactions,entities,duration)
             VALUES (7,900,'Ann',123,'legacy service','service',0,0,0,0,'',0,0,'[]','[]',0);
             PRAGMA user_version = 47;",
        ).unwrap();
        ensure_migrated(&mut conn).unwrap();
        ensure_migrated(&mut conn).unwrap();
        let row = chats::get_message(&conn, 7, 900).unwrap();
        assert_eq!(row.text, "legacy service");
        assert_eq!(row.service, None);
        assert!(!row.media_spoiler);
    }

    #[test]
    fn v50_local_channel_subscription_identity_migration_preserves_rows_and_reopens() {
        let db = open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        conn.execute_batch(
            "INSERT INTO local_channels (peer_id, access_hash, username, title, added_at)
             VALUES (9001, 123, 'test', 'Test', 1);
             ALTER TABLE local_channels DROP COLUMN subscription_id;
             PRAGMA user_version = 50;",
        )
        .unwrap();
        ensure_migrated(&mut conn).unwrap();
        ensure_migrated(&mut conn).unwrap();
        let (username, subscription_id): (String, Vec<u8>) = conn
            .query_row(
                "SELECT username, subscription_id FROM local_channels WHERE peer_id = 9001",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(username, "test");
        assert!(subscription_id.is_empty());
    }

    #[test]
    fn v51_migration_adds_todo_json_column_without_dropping_rows() {
        let db = open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        conn.execute(
            "INSERT INTO messages
                (peer_id, id, sender_name, date, text, kind, outgoing, edited,
                 image_w, image_h, file_name, file_size, playable, reactions,
                 entities, duration)
             VALUES (7, 42, 'Ann', 1, '', 'todo', 0, 0,
                     0, 0, 'Plan\n☐ A', 0, 0, '[]', '[]', 0)",
            [],
        )
        .unwrap();
        conn.execute_batch(
            "ALTER TABLE messages DROP COLUMN todo_json;
             PRAGMA user_version = 51;",
        )
        .unwrap();
        ensure_migrated(&mut conn).unwrap();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION);
        let (file_name, todo_json): (String, Option<String>) = conn
            .query_row(
                "SELECT file_name, todo_json FROM messages WHERE peer_id = 7 AND id = 42",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(file_name, "Plan\n☐ A");
        assert!(todo_json.is_none());
    }

    #[test]
    fn v42_tombstone_index_upgrade_preserves_rows_and_reopens() {
        let db = open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        conn.execute_batch(
            "DROP INDEX tombstones_by_message_id;
             ALTER TABLE message_tombstones DROP COLUMN keep_locally;
             INSERT INTO message_tombstones VALUES (7, 3, 123), (0, 5, 456);
             PRAGMA user_version = 42;",
        )
        .unwrap();
        ensure_migrated(&mut conn).unwrap();
        ensure_migrated(&mut conn).unwrap();
        let keys = conn
            .prepare("SELECT * FROM message_tombstones ORDER BY message_id")
            .unwrap()
            .query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i32>(1)?,
                    r.get::<_, i64>(2)?,
                ))
            })
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(keys, [(7, 3, 123), (0, 5, 456)]);
        assert_eq!(
            chats::deletion_choices(&conn, Some(7), &[3, 5]).unwrap(),
            std::collections::HashMap::from([(3, false), (5, false)])
        );
        let column: String = conn
            .query_row(
                "SELECT name FROM pragma_index_info('tombstones_by_message_id') WHERE seqno = 0",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(column, "message_id");
    }

    #[test]
    fn v49_migration_adds_media_identity_without_dropping_cached_media() {
        let db = open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        conn.execute(
            "INSERT INTO messages
                (peer_id, id, sender_name, date, text, kind, outgoing, edited,
                 image_w, image_h, file_name, file_size, playable, reactions,
                 entities, duration, media_path)
             VALUES (7, 1, 'Ann', 1, 'caption', 'photo', 0, 0,
                     640, 480, 'photo.jpg', 120, 0, '[]', '[]', 0, '/kept.jpg')",
            [],
        )
        .unwrap();
        conn.execute_batch(
            "ALTER TABLE messages DROP COLUMN media_identity;
             PRAGMA user_version = 49;",
        )
        .unwrap();

        ensure_migrated(&mut conn).unwrap();

        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        let (path, identity): (Option<String>, Option<String>) = conn
            .query_row(
                "SELECT media_path, media_identity FROM messages WHERE peer_id = 7 AND id = 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION);
        assert_eq!(path.as_deref(), Some("/kept.jpg"));
        assert_eq!(identity, None);
    }

    #[test]
    fn v44_migration_preserves_unread_totals_and_tracks_new_ids_on_reopen() {
        let path = std::env::temp_dir().join(format!(
            "project-alpha-v44-{}-{}.db",
            std::process::id(),
            rand::random::<u64>(),
        ));
        let peer_id = chats::CHANNEL_ID_CEILING - 21;
        {
            let db = open(&path).unwrap();
            let conn = db.lock().unwrap();
            conn.execute_batch(
                "DROP TABLE local_channel_unread;
                 PRAGMA user_version = 44;",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO local_channels
                    (peer_id, access_hash, title, username, added_at, unread_count, last_msg_id)
                 VALUES (?1, 11, 'Test', 'test', 100, 3, 10)",
                [peer_id],
            )
            .unwrap();
        }
        {
            let db = open(&path).unwrap();
            let conn = db.lock().unwrap();
            let version: i64 = conn
                .pragma_query_value(None, "user_version", |r| r.get(0))
                .unwrap();
            assert_eq!(version, SCHEMA_VERSION);
            assert_eq!(
                chats::list_local_channels(&conn).unwrap()[0].unread_count,
                3
            );
            assert_eq!(
                chats::update_local_channel_sync_in_tx(
                    &conn,
                    peer_id,
                    None,
                    None,
                    &[11, 11],
                    "post",
                    200,
                    false,
                )
                .unwrap(),
                1
            );
        }
        {
            let db = open(&path).unwrap();
            let conn = db.lock().unwrap();
            assert_eq!(
                chats::update_local_channel_sync_in_tx(
                    &conn,
                    peer_id,
                    None,
                    None,
                    &[11],
                    "post",
                    200,
                    false,
                )
                .unwrap(),
                0
            );
            assert_eq!(
                chats::list_local_channels(&conn).unwrap()[0].unread_count,
                4
            );
            chats::apply_deletion_inner(&conn, false, Some(peer_id), &[11]).unwrap();
            assert_eq!(
                chats::list_local_channels(&conn).unwrap()[0].unread_count,
                3
            );
            let channel = chats::list_local_channels(&conn).unwrap().pop().unwrap();
            assert!(channel.subscription_id.is_empty());
            assert!(chats::mark_local_channel_read(
                &conn,
                peer_id,
                &channel.subscription_id,
                channel.read_through_id,
            )
            .unwrap());
            assert_eq!(
                chats::list_local_channels(&conn).unwrap()[0].unread_count,
                0
            );
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn v43_migration_keeps_hard_deletes_and_preserves_new_choices_on_reopen() {
        let db = open(":memory:").unwrap();
        let mut conn = db.lock().unwrap();
        conn.execute_batch(
            "ALTER TABLE message_tombstones DROP COLUMN keep_locally;
             INSERT INTO message_tombstones VALUES (0, 17, 100);
             PRAGMA user_version = 43;",
        )
        .unwrap();
        ensure_migrated(&mut conn).unwrap();
        conn.execute_batch(
            "INSERT INTO message_tombstones (peer_id, message_id, deleted_at, keep_locally)
             VALUES (7, 18, 200, 1);",
        )
        .unwrap();
        ensure_migrated(&mut conn).unwrap();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION);
        assert_eq!(
            chats::deletion_choices(&conn, Some(7), &[17, 18]).unwrap(),
            std::collections::HashMap::from([(17, false), (18, true)])
        );
    }

    #[test]
    fn page_cache_is_capped_at_one_mib() {
        let db = open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        let cache: i64 = conn
            .pragma_query_value(None, "cache_size", |row| row.get(0))
            .unwrap();
        assert_eq!(cache, -1024);
    }

    /// RAM wave 1: connect keeps scratch pages in memory and bounds the WAL;
    /// mmap must stay disabled (default 0).
    #[test]
    fn connect_bounds_wal_and_temp_store_without_mmap() {
        let db = open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        let temp_store: i64 = conn
            .pragma_query_value(None, "temp_store", |row| row.get(0))
            .unwrap();
        assert_eq!(temp_store, 2, "temp_store must be MEMORY");
        let limit: i64 = conn
            .pragma_query_value(None, "journal_size_limit", |row| row.get(0))
            .unwrap();
        assert_eq!(limit, 4 * 1024 * 1024);
        // mmap must stay off. Builds compiled without mmap return no rows for
        // the pragma; that is "off" too. Anything else must be zero.
        use rusqlite::OptionalExtension;
        let mmap: Option<i64> = conn
            .pragma_query_value(None, "mmap_size", |row| row.get(0))
            .optional()
            .unwrap();
        assert_eq!(mmap.unwrap_or(0), 0, "mmap must stay off");
    }

    #[test]
    fn periodic_optimize_uses_only_an_idle_writer_and_runs_at_most_daily() {
        let db = open(":memory:").unwrap();
        db.last_optimize.store(0, Ordering::Relaxed);

        let writer = db.lock().unwrap();
        shrink_dbs(std::slice::from_ref(&db));
        assert_eq!(db.last_optimize.load(Ordering::Relaxed), 0);
        drop(writer);

        shrink_dbs(std::slice::from_ref(&db));
        let optimized_at = db.last_optimize.load(Ordering::Relaxed);
        assert!(optimized_at > 0);
        shrink_dbs(std::slice::from_ref(&db));
        assert_eq!(db.last_optimize.load(Ordering::Relaxed), optimized_at);
    }

    /// RAM wave 1 (live pass): shrink_dbs runs PRAGMA shrink_memory on the
    /// LIVE connections themselves — an :memory: one and a file-backed one —
    /// and both stay fully writable afterwards. An empty slice is a no-op.
    #[test]
    fn shrink_dbs_shrinks_live_connections_and_keeps_them_writable() {
        shrink_dbs(&[]);
        let mem = open(":memory:").unwrap();
        let dir =
            std::env::temp_dir().join(format!("project_alpha-shrink-dbs-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = open(dir.join("project_alpha.db")).unwrap();
        // Put a few pages into both caches so the shrink has something to do.
        for db in [&mem, &file] {
            let conn = db.lock().unwrap();
            conn.execute("INSERT INTO dc_home (dc_id) VALUES (1)", [])
                .unwrap();
        }
        shrink_dbs(&[mem.clone(), file.clone()]);
        // The very same live connections must still accept writes afterwards.
        mem.lock()
            .unwrap()
            .execute("INSERT INTO dc_home (dc_id) VALUES (2)", [])
            .unwrap();
        file.lock()
            .unwrap()
            .execute("INSERT INTO dc_home (dc_id) VALUES (3)", [])
            .unwrap();
        drop(mem);
        drop(file);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_damaged_file_is_replaced_and_still_opens() {
        let dir =
            std::env::temp_dir().join(format!("project_alpha-damaged-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("project_alpha.db");
        {
            let db = open(&path).unwrap();
            let conn = db.lock().unwrap();
            conn.execute("INSERT INTO dc_home (dc_id) VALUES (4)", [])
                .unwrap();
            conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")
                .unwrap();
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
        let count: i64 = conn
            .query_row("SELECT count(*) FROM messages", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 0);
        assert!(dir.join("project_alpha.db.damaged").exists());
        drop(conn);
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Windows refuses to replace a file that is open elsewhere. The original
    /// must remain byte-for-byte intact: truncating it would destroy the only
    /// readable copy when the staged replacement cannot be installed.
    #[test]
    fn a_damaged_file_held_open_is_never_truncated() {
        let dir = std::env::temp_dir().join(format!("project_alpha-held-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("project_alpha.db");
        {
            let db = open(&path).unwrap();
            let conn = db.lock().unwrap();
            conn.execute(
                "INSERT INTO update_state (pts, qts, date, seq) VALUES (1, 2, 3, 4)",
                [],
            )
            .unwrap();
            conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")
                .unwrap();
        }
        let mut bytes = std::fs::read(&path).unwrap();
        for byte in bytes.iter_mut().skip(8192) {
            *byte = 0xA5;
        }
        std::fs::write(&path, &bytes).unwrap();
        let damaged = std::fs::read(&path).unwrap();
        let holder = Connection::open(&path).unwrap();

        let result = open(&path);
        assert!(
            result.is_err(),
            "an occupied source cannot be atomically replaced"
        );
        assert_eq!(
            std::fs::read(&path).unwrap(),
            damaged,
            "failed recovery leaves the source untouched"
        );
        drop(holder);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn transient_lock_is_not_classified_as_corruption() {
        let dir =
            std::env::temp_dir().join(format!("project_alpha-health-lock-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("project_alpha.db");
        {
            let db = open(&path).unwrap();
            let conn = db.lock().unwrap();
            conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")
                .unwrap();
        }
        let holder = Connection::open(&path).unwrap();
        holder
            .execute_batch(
                "PRAGMA journal_mode = DELETE; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;",
            )
            .unwrap();
        let reader = Connection::open(&path).unwrap();
        reader.pragma_update(None, "busy_timeout", 0).unwrap();

        let error = health(&reader).expect_err("the exclusive holder blocks quick_check");
        assert!(
            !confirmed_corruption(&error),
            "SQLITE_BUSY/LOCKED must not enter recovery"
        );
        drop(reader);
        drop(holder);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn backup_failure_aborts_before_touching_the_original() {
        let dir =
            std::env::temp_dir().join(format!("project_alpha-backup-fail-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("project_alpha.db");
        let original = b"not a sqlite database";
        std::fs::write(&path, original).unwrap();
        let mut backup_name = path.as_os_str().to_owned();
        backup_name.push(".damaged");
        std::fs::create_dir(std::path::PathBuf::from(backup_name)).unwrap();

        let result = open(&path);

        assert!(
            result.is_err(),
            "recovery without a durable backup is forbidden"
        );
        assert_eq!(std::fs::read(&path).unwrap(), original);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A read-only counter open must neither create a missing database nor
    /// change its journal mode, and SQLite itself must reject writes.
    #[test]
    fn light_open_is_read_only_and_never_creates_or_migrates() {
        let dir = std::env::temp_dir().join(format!("project_alpha-light-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("project_alpha.db");
        assert!(open_light(&path).is_err());
        assert!(!path.exists(), "a light open must not create the file");
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode = DELETE; CREATE TABLE counter (value INTEGER);",
            )
            .unwrap();
        }
        {
            let db = open_light(&path).unwrap();
            let conn = db.lock().unwrap();
            let journal: String = conn
                .query_row("PRAGMA journal_mode", [], |row| row.get(0))
                .unwrap();
            assert_eq!(
                journal, "delete",
                "the light open must not switch the file to WAL"
            );
            let temp_store: i64 = conn
                .query_row("PRAGMA temp_store", [], |row| row.get(0))
                .unwrap();
            assert_eq!(
                temp_store, 2,
                "light read-only connections should keep temp data in memory"
            );
            assert!(conn.execute("INSERT INTO counter VALUES (1)", []).is_err());
            let tables: i64 = conn
                .query_row(
                    "SELECT count(*) FROM sqlite_master WHERE name = 'dialogs'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(tables, 0, "the light open still skips migrations");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn persistence_salvage_skips_bad_text_without_losing_later_revisions() {
        let db = open(":memory:").unwrap();
        let source = db.lock().unwrap();
        source
            .execute_batch(
                "INSERT INTO edited_message (peer_id, message_id, text, entities, date, saved_at) VALUES
                (7, 1, 'first', '[]', 1, 10),
                (7, 2, CAST(X'FF' AS TEXT), '[]', 2, 20),
                (7, 3, 'последнее', '[]', 3, 30);",
            )
            .unwrap();
        let mut target = Connection::open_in_memory().unwrap();
        migrate(&mut target).unwrap();
        salvage_into(&source, &mut target).unwrap();
        let texts = target
            .prepare("SELECT text FROM edited_message ORDER BY message_id")
            .unwrap()
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(texts, ["first", "последнее"]);
    }

    #[test]
    fn persistence_salvage_applies_missing_spoiler_metadata_after_copying_rows() {
        for (old_dialogs, old_channels) in [(true, true), (true, false), (false, true)] {
            let source = open(":memory:").unwrap();
            let conn = source.lock().unwrap();
            conn.execute_batch(
                "INSERT INTO dialogs (position, peer_id, kind, title, last_text, last_date, last_outgoing,
                    unread, pinned, archived, read_outbox, unread_reactions, last_id, muted, contact, bot)
                 VALUES (0, 7, 'user', 'known', 'sealed SECRET', 1, 0, 2, 0, 0, 0, 0, 1, 0, 0, 0),
                        (1, 8, 'user', 'unknown', 'kept on disk', 1, 0, 3, 0, 0, 0, 0, 1, 0, 0, 0);
                 INSERT INTO local_channels (peer_id, access_hash, username, title, added_at,
                    last_msg_id, last_text, last_date)
                 VALUES (9001, 123, 'known', 'Known', 1, 1, 'sealed SECRET', 1),
                        (9002, 123, 'unknown', 'Unknown', 1, 1, 'kept on disk', 1);",
            ).unwrap();
            for peer in [7, 9001] {
                conn.execute(
                    "INSERT INTO messages (peer_id, id, sender_name, date, text, kind, outgoing, edited,
                        image_w, image_h, file_name, file_size, playable, reactions, entities, duration,
                        ephemeral, deleted, media_path)
                     VALUES (?1, 1, '', 1, 'sealed SECRET', 'text', 0, 0, 0, 0, '', 0, 0, '[]', ?2, 0, 0, 0, '/kept')",
                    rusqlite::params![peer, r#"[{"kind":"spoiler","offset":7,"length":6}]"#],
                ).unwrap();
            }
            // Current schemas have an explicit trusted preview and a retained,
            // unverified excerpt; salvage must preserve both.
            for (table, old, known, unknown) in [
                ("dialogs", old_dialogs, 7, 8),
                ("local_channels", old_channels, 9001, 9002),
            ] {
                if old {
                    conn.execute_batch(&format!("ALTER TABLE {table} DROP COLUMN preview_unverified;")).unwrap();
                } else {
                    conn.execute(&format!("UPDATE {table} SET last_text = 'already verified' WHERE peer_id = ?1"), [known]).unwrap();
                    conn.execute(&format!("UPDATE {table} SET preview_unverified = 1 WHERE peer_id = ?1"), [unknown]).unwrap();
                }
            }
            if old_dialogs && old_channels {
                conn.execute_batch("DROP TABLE outbox_watermarks; PRAGMA user_version = 52;").unwrap();
            }
            let mut target = Connection::open_in_memory().unwrap();
            migrate(&mut target).unwrap();
            salvage_into(&conn, &mut target).unwrap();
            for (table, old, known, unknown) in [
                ("dialogs", old_dialogs, 7, 8),
                ("local_channels", old_channels, 9001, 9002),
            ] {
                let read = |id| target.query_row(
                    &format!("SELECT last_text, preview_unverified FROM {table} WHERE peer_id = ?1"),
                    [id],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
                ).unwrap();
                assert_eq!(read(known), (if old { "sealed ••••••" } else { "already verified" }.to_owned(), 0));
                assert_eq!(read(unknown), ("kept on disk".to_owned(), 1));
            }
        }
    }

    #[test]
    fn persistence_salvage_keeps_explicit_modern_values_even_if_legacy_hints_differ() {
        let source = open(":memory:").unwrap();
        let conn = source.lock().unwrap();
        conn.execute_batch(
            "INSERT INTO dialogs (position, peer_id, kind, title, last_text, last_date, last_outgoing,
                 unread, pinned, archived, read_outbox, unread_reactions, last_id, muted, contact, bot,
                 server_pinned, mute_until, last_sender_id, last_reply_to_id)
             VALUES (0, 7, 'user', 'Test', '', 1, 0, 0, 1, 0, 0, 0, 1, 1, 0, 0, 0, 0, 24, 12);
             INSERT INTO local_channels (peer_id, access_hash, username, title, added_at, last_msg_id, initial_synced)
             VALUES (9001, 123, 'test', 'Test', 1, 123, 0);",
        ).unwrap();
        let mut target = Connection::open_in_memory().unwrap();
        migrate(&mut target).unwrap();
        salvage_into(&conn, &mut target).unwrap();
        let unmodified: bool = target.query_row(
            "SELECT server_pinned = 0 AND mute_until = 0 AND last_sender_id = 24 AND last_reply_to_id = 12
                AND (SELECT initial_synced = 0 FROM local_channels WHERE peer_id = 9001)
             FROM dialogs WHERE peer_id = 7", [], |row| row.get(0),
        ).unwrap();
        assert!(unmodified);
    }

    #[test]
    fn persistence_recovery_matches_legacy_dialog_and_channel_migrations() {
        let dir = std::env::temp_dir().join(format!(
            "project-alpha-recovery-migration-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("legacy.db");
        versioned_binary_fixture(&path, 23);
        let source = connect(&path).unwrap();
        // The current base fixture already has several v41 fields. Remove them
        // so the source really has the old layout for these columns.
        source.execute_batch(
            "ALTER TABLE dialogs DROP COLUMN mute_until;
             ALTER TABLE dialogs DROP COLUMN server_pinned;
             ALTER TABLE local_channels DROP COLUMN initial_synced;
             UPDATE dialogs SET removed = 0, archived = 0, muted = 1, pinned = 1, local_pin_order = 0;
             UPDATE messages SET sender_id = 17, reply_to_id = 12;
             INSERT INTO local_channels (peer_id, access_hash, title, username, added_at, last_msg_id)
                 VALUES (9001, 123, 'Test', 'test', 1, 123);",
        ).unwrap();
        drop(source);
        let normal = dir.join("normal.db");
        std::fs::copy(&path, &normal).unwrap();
        let snapshot = |conn: &Connection| {
            conn.query_row(
                "SELECT server_pinned, mute_until, last_sender_id, last_reply_to_id,
                        (SELECT initial_synced FROM local_channels WHERE peer_id = 9001)
                 FROM dialogs WHERE peer_id = 7",
                [],
                |row| {
                    Ok((
                        row.get::<_, bool>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, Option<i64>>(2)?,
                        row.get::<_, Option<i32>>(3)?,
                        row.get::<_, bool>(4)?,
                    ))
                },
            )
            .unwrap()
        };
        let expected = snapshot(&open(&normal).unwrap().lock().unwrap());
        assert_eq!(expected, (true, 2_147_483_647, Some(17), Some(12), true));
        let source = connect(&path).unwrap();
        let recovered = recover_with_fs(&path, Some(source), &NativeFs).unwrap();
        let actual = snapshot(&recovered);
        drop(recovered);
        assert_eq!(snapshot(&open(&path).unwrap().lock().unwrap()), actual);
        std::fs::remove_dir_all(dir).unwrap();
        assert_eq!(actual, expected);
    }

    #[test]
    fn salvage_covers_session_and_every_local_only_table() {
        let db = open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        conn.execute("INSERT INTO dc_home VALUES (2)", []).unwrap();
        conn.execute(
            "INSERT INTO dc_option VALUES (2, '127.0.0.1', '', X'01')",
            [],
        )
        .unwrap();
        conn.execute("INSERT INTO peer_info VALUES (7, 123, 1)", [])
            .unwrap();
        conn.execute("INSERT INTO update_state VALUES (1, 2, 3, 4)", [])
            .unwrap();
        conn.execute("INSERT INTO channel_state VALUES (9, 10)", [])
            .unwrap();
        conn.execute(
            "INSERT INTO messages (peer_id, id, sender_name, date, text, kind, outgoing, edited,
                image_w, image_h, file_name, file_size, playable, reactions, entities, duration,
                ephemeral, deleted, media_path)
             VALUES (7, 1, '', 0, 'kept', 'text', 0, 0, 0, 0, '', 0, 0, '[]', '[]', 0, 0, 1, '/kept')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO dialogs (position, peer_id, kind, title, last_text, last_date, last_outgoing,
                unread, pinned, archived, read_outbox, unread_reactions, last_id, muted, contact, bot, removed)
             VALUES (0, 7, 'user', '', '', 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO edited_message (peer_id, message_id, text, entities, date, saved_at)
             VALUES (7, 1, 'old', '[]', 1, 2)",
            [],
        )
        .unwrap();
        conn.execute("INSERT INTO read_receipts VALUES (7, 1, 2)", [])
            .unwrap();
        conn.execute("INSERT INTO outbox_watermarks VALUES (7, 5)", []).unwrap();
        conn.execute("INSERT INTO last_seen VALUES (7, 'offline', 2)", [])
            .unwrap();
        conn.execute("INSERT INTO ghost_exceptions VALUES (7)", [])
            .unwrap();
        conn.execute("INSERT INTO ghost_typing_exceptions VALUES (7)", [])
            .unwrap();
        conn.execute("INSERT INTO ghost_read_peers VALUES (7)", [])
            .unwrap();
        conn.execute("INSERT INTO local_pins VALUES (7, 1)", [])
            .unwrap();
        conn.execute("INSERT INTO local_message_pins VALUES (7, 1, 100)", [])
            .unwrap();

        let mut target = Connection::open_in_memory().unwrap();
        migrate(&mut target).unwrap();
        salvage_into(&conn, &mut target).unwrap();

        for table in [
            "dc_home",
            "dc_option",
            "peer_info",
            "update_state",
            "channel_state",
            "dialogs",
            "messages",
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
            let count: i64 = target
                .query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(count, 1, "{table} was not salvaged");
        }
    }

    trait RestoreOutcome {
        fn must_be_fatal(self);
    }

    impl RestoreOutcome for () {
        fn must_be_fatal(self) {
            panic!("restore returned success after a database error");
        }
    }

    impl RestoreOutcome for rusqlite::Result<()> {
        fn must_be_fatal(self) {
            assert!(self.is_err(), "restore/commit errors are fatal to recovery");
        }
    }

    #[test]
    fn restore_row_and_commit_errors_are_fatal_and_atomic() {
        for commit_failure in [false, true] {
            let source = open(":memory:").unwrap();
            source
                .lock()
                .unwrap()
                .execute("INSERT INTO dc_home VALUES (2)", [])
                .unwrap();
            let mut target = Connection::open_in_memory().unwrap();
            migrate(&mut target).unwrap();
            if commit_failure {
                target
                    .execute_batch(
                        "PRAGMA foreign_keys = ON;
                     CREATE TABLE recovery_parent (id INTEGER PRIMARY KEY);
                     CREATE TABLE recovery_child (
                        id INTEGER REFERENCES recovery_parent(id) DEFERRABLE INITIALLY DEFERRED);
                     CREATE TRIGGER fail_recovery_commit AFTER INSERT ON dc_home
                     BEGIN INSERT INTO recovery_child VALUES (1); END;",
                    )
                    .unwrap();
            } else {
                target
                    .execute_batch(
                        "CREATE TRIGGER fail_recovery_row BEFORE INSERT ON dc_home
                     BEGIN SELECT RAISE(ABORT, 'restore failpoint'); END;",
                    )
                    .unwrap();
            }

            salvage_into(&source.lock().unwrap(), &mut target).must_be_fatal();
            let restored: i64 = target
                .query_row("SELECT count(*) FROM dc_home", [], |row| row.get(0))
                .unwrap();
            assert_eq!(
                restored, 0,
                "a failed restore cannot expose a partial generation"
            );
        }
    }

    struct FailFs {
        backup: bool,
        replace: bool,
    }

    impl RecoveryFs for FailFs {
        fn copy_durable(&self, source: &Path, destination: &Path) -> std::io::Result<()> {
            if self.backup {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "backup failpoint",
                ));
            }
            NativeFs.copy_durable(source, destination)
        }

        fn rename(&self, source: &Path, destination: &Path) -> std::io::Result<()> {
            NativeFs.rename(source, destination)
        }

        fn replace(&self, staged: &Path, target: &Path) -> std::io::Result<()> {
            if self.replace {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "replace failpoint",
                ));
            }
            NativeFs.replace(staged, target)
        }

        fn remove_file(&self, path: &Path) -> std::io::Result<()> {
            NativeFs.remove_file(path)
        }
    }

    #[test]
    fn recovery_fs_failpoints_never_damage_the_source() {
        for (backup, replace) in [(true, false), (false, true)] {
            let dir = std::env::temp_dir().join(format!(
                "project_alpha-recovery-fail-{backup}-{replace}-{}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let path = dir.join("project_alpha.db");
            let mut source = connect(&path).unwrap();
            migrate(&mut source).unwrap();
            source
                .execute("INSERT INTO dc_home VALUES (2)", [])
                .unwrap();
            source
                .execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")
                .unwrap();
            let original = std::fs::read(&path).unwrap();

            let result = recover_with_fs(&path, Some(source), &FailFs { backup, replace });

            assert!(
                result.is_err(),
                "backup={backup} replace={replace} must abort recovery"
            );
            assert_eq!(
                std::fs::read(&path).unwrap(),
                original,
                "source bytes are unchanged"
            );
            let check = Connection::open(&path).unwrap();
            assert_eq!(
                check
                    .query_row("SELECT dc_id FROM dc_home", [], |row| row.get::<_, i64>(0))
                    .unwrap(),
                2
            );
            drop(check);
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    fn versioned_binary_fixture(path: &Path, version: i64) {
        let conn = connect(path).unwrap();
        conn.execute_batch(
            "CREATE TABLE dc_home (dc_id INTEGER NOT NULL PRIMARY KEY);
             CREATE TABLE dc_option (
                dc_id INTEGER NOT NULL PRIMARY KEY, ipv4 TEXT NOT NULL,
                ipv6 TEXT NOT NULL, auth_key BLOB);
             CREATE TABLE peer_info (peer_id INTEGER NOT NULL PRIMARY KEY, hash INTEGER, subtype INTEGER);
             CREATE TABLE update_state (pts INTEGER NOT NULL, qts INTEGER NOT NULL, date INTEGER NOT NULL, seq INTEGER NOT NULL);
             CREATE TABLE channel_state (peer_id INTEGER NOT NULL PRIMARY KEY, pts INTEGER NOT NULL);",
        )
        .unwrap();
        conn.execute_batch(chats::SCHEMA).unwrap();
        if version == 14 {
            conn.execute_batch("ALTER TABLE messages DROP COLUMN ephemeral")
                .unwrap();
        }
        if version >= 15 {
            conn.execute_batch(
                "CREATE TABLE ghost_exceptions (peer_id INTEGER NOT NULL PRIMARY KEY) WITHOUT ROWID;
                 ALTER TABLE messages ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0;
                 ALTER TABLE messages ADD COLUMN deleted_at INTEGER;
                 ALTER TABLE messages ADD COLUMN media_path TEXT;",
            )
            .unwrap();
        }
        if version >= 16 {
            conn.execute_batch("ALTER TABLE dialogs ADD COLUMN removed INTEGER NOT NULL DEFAULT 0")
                .unwrap();
        }
        if version >= 17 {
            conn.execute_batch("CREATE INDEX messages_by_id ON messages(id)")
                .unwrap();
        }
        if version >= 18 {
            conn.execute_batch(
                "ALTER TABLE dialogs ADD COLUMN ghost_read INTEGER NOT NULL DEFAULT 0",
            )
            .unwrap();
        }
        if version >= 19 {
            conn.execute_batch(
                "CREATE TABLE read_receipts (peer_id INTEGER NOT NULL, max_id INTEGER NOT NULL, at INTEGER NOT NULL);
                 CREATE INDEX receipts_by_peer ON read_receipts(peer_id, at);
                 CREATE TABLE last_seen (peer_id INTEGER NOT NULL PRIMARY KEY, kind TEXT NOT NULL, at INTEGER NOT NULL);",
            )
            .unwrap();
        }
        if version >= 20 {
            conn.execute_batch(
                "CREATE TABLE ghost_typing_exceptions (peer_id INTEGER NOT NULL PRIMARY KEY) WITHOUT ROWID",
            )
            .unwrap();
        }
        if version >= 21 {
            conn.execute_batch("ALTER TABLE messages ADD COLUMN stripped TEXT")
                .unwrap();
        }
        if version >= 22 {
            conn.execute_batch(
                "CREATE TABLE edited_message (
                    peer_id INTEGER NOT NULL, message_id INTEGER NOT NULL, text TEXT NOT NULL,
                    entities TEXT NOT NULL, date INTEGER NOT NULL, saved_at INTEGER NOT NULL);
                 CREATE INDEX revisions_by_message ON edited_message(peer_id, message_id, saved_at);",
            )
            .unwrap();
        }
        if version >= 23 {
            conn.execute_batch(
                "ALTER TABLE messages ADD COLUMN fwd_name TEXT NOT NULL DEFAULT '';
                 ALTER TABLE messages ADD COLUMN fwd_date INTEGER NOT NULL DEFAULT 0;
                 ALTER TABLE messages ADD COLUMN poll_json TEXT;
                 ALTER TABLE messages ADD COLUMN poll_id INTEGER;
                 ALTER TABLE dialogs ADD COLUMN local_pin_order INTEGER NOT NULL DEFAULT 0;
                 CREATE INDEX messages_by_poll ON messages(poll_id) WHERE poll_id IS NOT NULL;",
            )
            .unwrap();
        }
        if version >= 24 {
            conn.execute_batch(
                "CREATE TABLE ghost_read_peers (peer_id INTEGER NOT NULL PRIMARY KEY) WITHOUT ROWID;
                 CREATE TABLE local_pins (peer_id INTEGER NOT NULL PRIMARY KEY, pin_order INTEGER NOT NULL) WITHOUT ROWID;",
            )
            .unwrap();
        }
        conn.execute("INSERT INTO dc_home VALUES (4)", []).unwrap();
        conn.execute(
            "INSERT INTO dc_option VALUES (4, '127.0.0.1', '', X'0102')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO dialogs (position, peer_id, kind, title, last_text, last_date, last_outgoing,
                unread, pinned, archived, read_outbox, unread_reactions, last_id, muted, contact, bot)
             VALUES (0, 7, 'user', 'Ann', 'kept', 1, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0)",
            [],
        )
        .unwrap();
        if version == 14 {
            conn.execute(
                "INSERT INTO messages (peer_id, id, sender_name, date, text, kind, outgoing, edited,
                    image_w, image_h, file_name, file_size, playable, reactions, entities, duration)
                 VALUES (7, 1, '', 1, 'old live', 'text', 0, 0, 0, 0, '', 0, 0, '[]', '[]', 0)",
                [],
            )
            .unwrap();
        } else {
            conn.execute(
                "INSERT INTO messages (peer_id, id, sender_name, date, text, kind, outgoing, edited,
                    image_w, image_h, file_name, file_size, playable, reactions, entities, duration,
                    ephemeral, deleted, deleted_at, media_path)
                 VALUES (7, 1, '', 1, 'deleted', 'text', 0, 0, 0, 0, '', 0, 0, '[]', '[]', 0, 0, 1, 2, '/kept')",
                [],
            )
            .unwrap();
            conn.execute("INSERT INTO ghost_exceptions VALUES (7)", [])
                .unwrap();
        }
        if version >= 16 {
            conn.execute("UPDATE dialogs SET removed = 1 WHERE peer_id = 7", [])
                .unwrap();
        }
        if version >= 18 {
            conn.execute("UPDATE dialogs SET ghost_read = 1 WHERE peer_id = 7", [])
                .unwrap();
        }
        if version >= 19 {
            conn.execute("INSERT INTO read_receipts VALUES (7, 1, 3)", [])
                .unwrap();
            conn.execute("INSERT INTO last_seen VALUES (7, 'offline', 3)", [])
                .unwrap();
        }
        if version >= 20 {
            conn.execute("INSERT INTO ghost_typing_exceptions VALUES (7)", [])
                .unwrap();
        }
        if version >= 22 {
            conn.execute(
                "INSERT INTO edited_message VALUES (7, 1, 'v1', '[]', 1, 3)",
                [],
            )
            .unwrap();
        }
        if version >= 23 {
            conn.execute(
                "UPDATE dialogs SET local_pin_order = 7 WHERE peer_id = 7",
                [],
            )
            .unwrap();
        }
        if version >= 24 {
            conn.execute("INSERT INTO ghost_read_peers VALUES (7)", [])
                .unwrap();
            conn.execute("INSERT INTO local_pins VALUES (7, 7)", [])
                .unwrap();
        }
        conn.execute_batch(&format!("PRAGMA user_version = {version}"))
            .unwrap();
    }

    #[test]
    fn real_versioned_binary_fixtures_survive_staged_recovery() {
        for version in [14, 16, 23, 24] {
            let dir = std::env::temp_dir().join(format!(
                "project_alpha-recovery-v{version}-{}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let path = dir.join("project_alpha.db");
            versioned_binary_fixture(&path, version);
            let source = connect(&path).unwrap();

            let conn = recover_with_fs(&path, Some(source), &NativeFs).unwrap();

            assert!(is_healthy(&conn));
            assert_eq!(
                conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                    .unwrap(),
                SCHEMA_VERSION
            );
            assert_eq!(
                conn.query_row("SELECT dc_id FROM dc_home", [], |row| row.get::<_, i64>(0))
                    .unwrap(),
                4
            );
            let auth: Vec<u8> = conn
                .query_row("SELECT auth_key FROM dc_option", [], |row| row.get(0))
                .unwrap();
            assert_eq!(auth, [1, 2]);
            assert_eq!(
                conn.query_row("SELECT count(*) FROM dialogs", [], |row| row
                    .get::<_, i64>(0))
                    .unwrap(),
                1
            );
            if version >= 16 {
                assert_eq!(
                    conn.query_row("SELECT removed FROM dialogs", [], |row| row
                        .get::<_, i64>(0))
                        .unwrap(),
                    1
                );
                let kept: (i64, String) = conn
                    .query_row("SELECT deleted, media_path FROM messages", [], |row| {
                        Ok((row.get(0)?, row.get(1)?))
                    })
                    .unwrap();
                assert_eq!(kept, (1, "/kept".into()));
            }
            if version >= 18 {
                assert_eq!(
                    conn.query_row("SELECT ghost_read FROM dialogs", [], |row| row
                        .get::<_, i64>(0))
                        .unwrap(),
                    1
                );
            }
            if version >= 19 {
                assert_eq!(
                    conn.query_row("SELECT count(*) FROM read_receipts", [], |row| row
                        .get::<_, i64>(0))
                        .unwrap(),
                    1
                );
                assert_eq!(
                    conn.query_row("SELECT count(*) FROM last_seen", [], |row| row
                        .get::<_, i64>(0))
                        .unwrap(),
                    1
                );
            }
            if version >= 20 {
                assert_eq!(
                    conn.query_row("SELECT count(*) FROM ghost_typing_exceptions", [], |row| {
                        row.get::<_, i64>(0)
                    })
                    .unwrap(),
                    1
                );
            }
            if version >= 22 {
                assert_eq!(
                    conn.query_row("SELECT count(*) FROM edited_message", [], |row| row
                        .get::<_, i64>(0))
                        .unwrap(),
                    1
                );
            }
            if version >= 23 {
                assert_eq!(
                    conn.query_row("SELECT local_pin_order FROM dialogs", [], |row| row
                        .get::<_, i64>(0))
                        .unwrap(),
                    7
                );
            }
            if version >= 24 {
                assert_eq!(
                    conn.query_row("SELECT count(*) FROM ghost_read_peers", [], |row| row
                        .get::<_, i64>(0))
                        .unwrap(),
                    1
                );
                assert_eq!(
                    conn.query_row("SELECT count(*) FROM local_pins", [], |row| row
                        .get::<_, i64>(0))
                        .unwrap(),
                    1
                );
            }
            drop(conn);
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn connect_failure_still_salvages_partially_readable_tables() {
        let dir = std::env::temp_dir().join(format!(
            "project_alpha-recovery-connect-fail-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("project_alpha.db");
        versioned_binary_fixture(&path, 24);
        let (messages_root, page_size) = {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;")
                .unwrap();
            let root = conn
                .query_row(
                    "SELECT rootpage FROM sqlite_master WHERE name = 'messages'",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap();
            let page_size = conn
                .query_row("PRAGMA page_size", [], |row| row.get::<_, i64>(0))
                .unwrap();
            (root, page_size)
        };
        // Damage only the messages B-tree. The schema and every local-only
        // table remain readable through a raw read-only connection.
        let mut bytes = std::fs::read(&path).unwrap();
        let start = ((messages_root - 1) * page_size) as usize;
        let end = start + page_size as usize;
        bytes[start..end].fill(0xA5);
        std::fs::write(&path, bytes).unwrap();
        {
            let raw = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
            assert_eq!(
                raw.query_row("SELECT dc_id FROM dc_home", [], |row| row.get::<_, i64>(0))
                    .unwrap(),
                4
            );
            assert!(
                raw.query_row(
                    "SELECT text FROM messages WHERE peer_id = 7 AND id = 1",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .is_err()
            );
        }

        // None is open()'s connection-setup failpoint: a WAL pragma returned
        // confirmed corruption, so no configured Connection reached recovery.
        let conn = recover_with_fs(&path, None, &NativeFs).unwrap();

        assert_eq!(
            conn.query_row("SELECT dc_id FROM dc_home", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            4
        );
        let auth: Vec<u8> = conn
            .query_row("SELECT auth_key FROM dc_option", [], |row| row.get(0))
            .unwrap();
        assert_eq!(auth, [1, 2]);
        assert_eq!(
            conn.query_row("SELECT count(*) FROM dialogs", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            conn.query_row("SELECT count(*) FROM edited_message", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            conn.query_row("SELECT count(*) FROM read_receipts", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            conn.query_row("SELECT count(*) FROM last_seen", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            conn.query_row("SELECT count(*) FROM ghost_read_peers", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            conn.query_row("SELECT count(*) FROM local_pins", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            conn.query_row("SELECT count(*) FROM messages", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        drop(conn);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The account-wide message-id index exists on a fresh database and is
    /// added to a v16 one on the next open (the migration path real installs
    /// take).
    #[test]
    fn account_wide_id_lookups_have_an_index() {
        let dir = std::env::temp_dir().join(format!("project_alpha-index-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("project_alpha.db");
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
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION);
        // The whole message surface works again: write and read the TTL column.
        conn.execute(
            "UPDATE messages SET ephemeral = 1 WHERE peer_id = 7 AND id = 1",
            [],
        )
        .unwrap();
        let ephemeral: i32 = conn
            .query_row(
                "SELECT ephemeral FROM messages WHERE peer_id = 7 AND id = 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(ephemeral, 1);
        // The v24 side tables exist and the ghost sync writes them.
        chats::set_ghost_read(&conn, 7, true).unwrap();
        let marked: i64 = conn
            .query_row("SELECT COUNT(*) FROM ghost_read_peers", [], |r| r.get(0))
            .unwrap();
        assert_eq!(marked, 1);
    }

    /// Fills the right-most leaf page of the messages B-tree with garbage while
    /// the root and every earlier leaf stay intact. A scan in key order reads
    /// the early preserved rows and only then steps onto a corrupt NON-root
    /// page — the exact shape that used to drop the whole table (N-03). The
    /// walk follows the actual page flags (table or index b-tree) rather than
    /// assuming one representation, and asserts the layout so a wrong
    /// assumption fails loudly instead of corrupting the wrong page.
    fn corrupt_rightmost_messages_leaf(path: &Path) {
        let (root, page_size) = {
            let conn = Connection::open(path).unwrap();
            let root: i64 = conn
                .query_row(
                    "SELECT rootpage FROM sqlite_master WHERE name = 'messages'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            let page_size: i64 = conn
                .query_row("PRAGMA page_size", [], |r| r.get(0))
                .unwrap();
            (root as usize, page_size as usize)
        };
        let mut bytes = std::fs::read(path).unwrap();
        let page_off = |n: usize| (n - 1) * page_size;
        let max_pages = bytes.len() / page_size;
        let mut page = root;
        let mut depth = 0usize;
        loop {
            let off = page_off(page);
            match bytes[off] {
                // Interior table (0x02) or index (0x05) page: the right-most
                // child pointer sits at header offset 8 and leads to the
                // largest keys, i.e. the leaf a key-order scan reaches last.
                0x02 | 0x05 => {
                    let rightmost = u32::from_be_bytes([
                        bytes[off + 8],
                        bytes[off + 9],
                        bytes[off + 10],
                        bytes[off + 11],
                    ]) as usize;
                    assert!(
                        rightmost >= 2 && rightmost <= max_pages,
                        "bad right-most child {rightmost}"
                    );
                    page = rightmost;
                    depth += 1;
                    assert!(depth <= max_pages, "the B-tree walk did not terminate");
                }
                // Leaf table (0x0A) or index (0x0D) page.
                0x0A | 0x0D => break,
                other => panic!("unexpected messages B-tree flag {other:#x} on page {page}"),
            }
        }
        assert!(
            depth >= 1,
            "the messages table must span multiple pages (a non-root leaf)"
        );
        let leaf_off = page_off(page);
        bytes[leaf_off..leaf_off + page_size].fill(0xA5);
        std::fs::write(path, bytes).unwrap();
    }

    #[test]
    fn salvage_keeps_the_readable_prefix_of_a_damaged_multi_page_table() {
        let dir = std::env::temp_dir().join(format!(
            "project_alpha-salvage-prefix-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("project_alpha.db");
        versioned_binary_fixture(&path, 24);
        // Grow the messages B-tree across many leaf pages, every row preserved.
        const EXTRA: i32 = 300;
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch("BEGIN").unwrap();
            for id in 100..100 + EXTRA {
                conn.execute(
                    "INSERT INTO messages (peer_id, id, sender_name, date, text, kind, outgoing,
                        edited, image_w, image_h, file_name, file_size, playable, reactions,
                        entities, duration, ephemeral, deleted, deleted_at, media_path)
                     VALUES (7, ?1, '', 1, ?2, 'text', 0, 0, 0, 0, '', 0, 0, '[]', '[]', 0, 0, 1, 2, NULL)",
                    rusqlite::params![id, "x".repeat(200)],
                )
                .unwrap();
            }
            conn.execute_batch(
                "COMMIT; PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;",
            )
            .unwrap();
        }
        corrupt_rightmost_messages_leaf(&path);
        let total_preserved = 1 + EXTRA as usize; // the fixture's (7,1) row plus the bulk

        // Premise: a raw scan reads the early rows and then dies on the bad leaf.
        {
            let raw = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
            let mut stmt = raw
                .prepare("SELECT * FROM messages WHERE deleted = 1 OR media_path IS NOT NULL")
                .unwrap();
            let count = stmt.column_count();
            let mut read = 0usize;
            let mut damaged = false;
            let rows = stmt
                .query_map([], |row| {
                    (0..count)
                        .map(|i| row.get::<_, rusqlite::types::Value>(i))
                        .collect::<rusqlite::Result<Vec<_>>>()
                })
                .unwrap();
            for row in rows {
                match row {
                    Ok(_) => read += 1,
                    Err(_) => {
                        damaged = true;
                        break;
                    }
                }
            }
            assert!(damaged, "the fixture must actually damage the scan");
            assert!(
                read > 0 && read < total_preserved,
                "some early rows read, the tail is lost: read={read}"
            );
        }

        // N-03: the readable prefix is salvaged, not the whole table dropped.
        let raw = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let mut streamed_check = Connection::open_in_memory().unwrap();
        migrate(&mut streamed_check).unwrap();
        salvage_into(&raw, &mut streamed_check).unwrap();
        let streamed_count: i64 = streamed_check
            .query_row("SELECT count(*) FROM messages", [], |r| r.get(0))
            .unwrap();
        assert!(
            streamed_count > 0 && (streamed_count as usize) < total_preserved,
            "the prefix is kept, the corrupt tail is not: {streamed_count} rows"
        );
        let earliest_id: i32 = streamed_check
            .query_row(
                "SELECT id FROM messages ORDER BY peer_id, id LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            earliest_id, 1,
            "the earliest preserved row (the fixture's id 1) survives"
        );
        drop(streamed_check);
        drop(raw);

        // Full recovery restores that prefix durably, alongside other tables.
        let conn = recover_with_fs(&path, None, &NativeFs).unwrap();
        let kept: i64 = conn
            .query_row("SELECT count(*) FROM messages", [], |r| r.get(0))
            .unwrap();
        assert!(kept > 0 && kept < total_preserved as i64, "kept={kept}");
        let first: (i64, i32, String) = conn
            .query_row(
                "SELECT peer_id, id, text FROM messages ORDER BY peer_id, id LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(first, (7, 1, "deleted".to_owned()));
        assert_eq!(
            conn.query_row("SELECT dc_id FROM dc_home", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            4
        );
        drop(conn);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn v25_to_v26_adds_comments_replies_count_and_invert_media_columns() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE messages (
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
                deleted INTEGER NOT NULL DEFAULT 0,
                deleted_at INTEGER,
                media_path TEXT,
                stripped TEXT,
                fwd_name TEXT NOT NULL DEFAULT '',
                fwd_date INTEGER NOT NULL DEFAULT 0,
                poll_json TEXT,
                poll_id INTEGER,
                PRIMARY KEY (peer_id, id)) WITHOUT ROWID;
             CREATE TABLE edited_message (
                peer_id INTEGER NOT NULL,
                message_id INTEGER NOT NULL,
                text TEXT NOT NULL,
                entities TEXT NOT NULL,
                date INTEGER NOT NULL,
                saved_at INTEGER NOT NULL);
             CREATE INDEX revisions_by_message
                ON edited_message(peer_id, message_id, saved_at);
             PRAGMA user_version = 25;",
        )
        .unwrap();
        migrate(&mut conn).unwrap();
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION);
        let cols: Vec<String> = conn
            .prepare("PRAGMA table_info(messages)")
            .unwrap()
            .query_map([], |r| r.get(1))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert!(cols.iter().any(|c| c == "comments"));
        assert!(cols.iter().any(|c| c == "replies_count"));
        assert!(cols.iter().any(|c| c == "invert_media"));
    }

    #[test]
    fn local_message_pin_migration_from_v27_and_fresh_open() {
        let fresh = open(":memory:").unwrap();
        {
            let conn = fresh.lock().unwrap();
            let version: i64 = conn
                .query_row("PRAGMA user_version", [], |r| r.get(0))
                .unwrap();
            assert_eq!(version, SCHEMA_VERSION);
            let indexes: Vec<String> = conn
                .prepare("PRAGMA index_list(local_message_pins)")
                .unwrap()
                .query_map([], |r| r.get(1))
                .unwrap()
                .collect::<rusqlite::Result<_>>()
                .unwrap();
            assert!(
                indexes
                    .iter()
                    .any(|name| name == "local_message_pins_order")
            );
        }

        let dir =
            std::env::temp_dir().join(format!("project_alpha-v27-to-v28-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("project_alpha.db");
        {
            let db = open(&path).unwrap();
            let conn = db.lock().unwrap();
            conn.execute_batch(
                "DROP TABLE local_message_pins;
                 PRAGMA user_version = 27;",
            )
            .unwrap();
        }
        {
            let mut conn = Connection::open(&path).unwrap();
            migrate(&mut conn).unwrap();
            let version: i64 = conn
                .query_row("PRAGMA user_version", [], |r| r.get(0))
                .unwrap();
            assert_eq!(version, SCHEMA_VERSION);
            conn.execute("INSERT INTO local_message_pins VALUES (7, 42, 12345)", [])
                .unwrap();
            assert!(
                conn.execute("INSERT INTO local_message_pins VALUES (7, 0, 12345)", [])
                    .is_err(),
                "CHECK (message_id > 0) must reject non-positive message IDs"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn local_message_pin_salvage_and_recovery_preserves_pins() {
        let dir = std::env::temp_dir().join(format!(
            "project_alpha-salvage-msg-pins-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("project_alpha.db");
        {
            let db = open(&path).unwrap();
            let conn = db.lock().unwrap();
            conn.execute("INSERT INTO dc_home VALUES (2)", []).unwrap();
            conn.execute("INSERT INTO local_message_pins VALUES (7, 10, 500)", [])
                .unwrap();
            conn.execute("INSERT INTO local_message_pins VALUES (7, 11, 600)", [])
                .unwrap();
        }
        let source = connect(&path).unwrap();
        let conn = recover_with_fs(&path, Some(source), &NativeFs).unwrap();
        let pins: Vec<(i64, i32, i64)> = conn
            .prepare("SELECT peer_id, message_id, pinned_at FROM local_message_pins ORDER BY pinned_at DESC, message_id DESC")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(pins, vec![(7, 11, 600), (7, 10, 500)]);
        drop(conn);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn local_channels_salvage_and_recovery_preserves_channels() {
        let dir = std::env::temp_dir().join(format!(
            "project_alpha-salvage-local-ch-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("project_alpha.db");
        {
            let db = open(&path).unwrap();
            let conn = db.lock().unwrap();
            conn.execute(
                "INSERT INTO local_channels (peer_id, access_hash, title, username, added_at) VALUES (9001, 12345, 'Test Ch', 'testch', 1700000000)",
                [],
            )
            .unwrap();
            conn.execute(
                "UPDATE local_channels SET unread_count = 1 WHERE peer_id = 9001",
                [],
            )
            .unwrap();
            conn.execute("INSERT INTO local_channel_unread VALUES (9001, 12)", [])
                .unwrap();
        }
        let source = connect(&path).unwrap();
        let conn = recover_with_fs(&path, Some(source), &NativeFs).unwrap();
        assert_eq!(
            conn.query_row(
                "SELECT message_id FROM local_channel_unread WHERE peer_id = 9001",
                [],
                |r| r.get::<_, i32>(0),
            )
            .unwrap(),
            12
        );
        let rows: Vec<(i64, String, String)> = conn
            .prepare("SELECT peer_id, title, username FROM local_channels")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(
            rows,
            vec![(9001, "Test Ch".to_owned(), "testch".to_owned())]
        );
        drop(conn);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn v29_partial_and_covering_indexes_are_used_by_query_plans() {
        let dir =
            std::env::temp_dir().join(format!("project_alpha-v29-indexes-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("project_alpha.db");
        {
            let db = open(&path).unwrap();
            let conn = db.lock().unwrap();
            conn.execute_batch(
                "DROP INDEX messages_by_sender_date;
                 DROP INDEX messages_live_by_peer;
                 DROP INDEX local_message_pins_by_msg;
                 PRAGMA user_version = 28;",
            )
            .unwrap();
        }
        let db = open(&path).unwrap();
        let conn = db.lock().unwrap();
        assert_eq!(
            conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            SCHEMA_VERSION
        );
        let has_reply_markup: bool = conn
            .prepare("PRAGMA table_info(messages)")
            .unwrap()
            .query_map([], |r| r.get::<_, String>(1))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap()
            .iter()
            .any(|name| name == "reply_markup_json");
        assert!(has_reply_markup);

        let has_index = |table: &str, index: &str| -> bool {
            conn.prepare(&format!("PRAGMA index_list({table})"))
                .unwrap()
                .query_map([], |r| r.get::<_, String>(1))
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap()
                .iter()
                .any(|name| name == index)
        };
        assert!(has_index("messages", "messages_by_sender_date"));
        assert!(has_index("messages", "messages_live_by_peer"));
        assert!(has_index("messages", "messages_feed_order"));
        assert!(has_index("local_message_pins", "local_message_pins_by_msg"));

        let explain = |sql: &str| -> String {
            conn.prepare(sql)
                .unwrap()
                .query_map([], |r| r.get::<_, String>(3))
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap()
                .join("\n")
        };

        let activity_plan = explain(
            "EXPLAIN QUERY PLAN
             SELECT m.date, d.title, d.kind, m.peer_id
             FROM messages m
             LEFT JOIN dialogs d ON d.peer_id = m.peer_id
             WHERE m.sender_id = 42
             ORDER BY m.date DESC
             LIMIT 1",
        );
        assert!(
            activity_plan.contains("messages_by_sender_date"),
            "expected messages_by_sender_date in plan: {activity_plan}"
        );

        let live_count_plan = explain(
            "EXPLAIN QUERY PLAN
             SELECT count(*) FROM messages WHERE peer_id = 7 AND deleted = 0",
        );
        assert!(
            live_count_plan.contains("messages_live_by_peer"),
            "expected messages_live_by_peer in plan: {live_count_plan}"
        );

        conn.execute(
            "INSERT INTO messages (peer_id, id, sender_id, sender_name, date, text, kind, outgoing, edited, image_w, image_h, file_name, file_size, playable, reactions, entities, duration, ephemeral, deleted, media_path, reply_markup_json)
             VALUES (7, 99, 42, 'Bot', 1700000000, 'hi', 'text', 0, 0, 0, 0, '', 0, 0, '[]', '[]', 0, 0, 0, '/tmp/file.jpg', '[[{\"text\":\"Tap\",\"kind\":\"callback\",\"data\":\"AQ==\"}]]')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO outgoing_queue (peer_id, topic_id, reply_to, random_ids, payload, next_try, attempt, error)
             VALUES (7, NULL, NULL, '[777]', '{\"kind\":\"text\",\"body\":\"queued\"}', 100, 0, NULL)",
            [],
        )
        .unwrap();
        let target_dir =
            std::env::temp_dir().join(format!("project_alpha-salvage-v30-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&target_dir);
        std::fs::create_dir_all(&target_dir).unwrap();
        let target_path = target_dir.join("cache.sqlite3");
        let target_db = open(&target_path).unwrap();
        {
            let mut target_conn = target_db.lock().unwrap();
            salvage_into(&conn, &mut target_conn).unwrap();
            let salvaged: Option<String> = target_conn
                .query_row(
                    "SELECT reply_markup_json FROM messages WHERE peer_id = 7 AND id = 99",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert!(salvaged.as_deref().unwrap_or("").contains("Tap"));
            let salvaged_q: i64 = target_conn
                .query_row(
                    "SELECT COUNT(*) FROM outgoing_queue WHERE peer_id = 7",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(salvaged_q, 1);
        }
        drop(target_db);
        let _ = std::fs::remove_dir_all(&target_dir);

        drop(conn);
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn salvage_preserves_peer_hold_without_a_matching_queue_entry() -> rusqlite::Result<()> {
        let source = open(":memory:")?;
        let target = open(":memory:")?;
        let source = source.lock().unwrap();
        let mut target = target.lock().unwrap();
        source.execute(
            "INSERT INTO peer_purge_holds VALUES (7, 'PEER_PURGE_PRE_RPC')",
            [],
        )?;
        salvage_into(&source, &mut target)?;
        let count: i64 = target.query_row(
            "SELECT COUNT(*) FROM peer_purge_holds WHERE peer_id = 7 AND state = 'PEER_PURGE_PRE_RPC'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(count, 1);
        Ok(())
    }

    #[test]
    fn salvage_preserves_export_policy_and_removed_dialog_messages() -> rusqlite::Result<()> {
        let source = Connection::open_in_memory()?;
        let mut target = Connection::open_in_memory()?;
        for db in [&source, &target] {
            db.execute_batch(
                "CREATE TABLE dialogs(peer_id INTEGER PRIMARY KEY, removed INTEGER);
                 CREATE TABLE messages(peer_id INTEGER, deleted INTEGER, media_path TEXT);
                 CREATE TABLE peer_export_policy(peer_id INTEGER PRIMARY KEY, policy INTEGER);",
            )?;
        }
        source.execute_batch(
            "INSERT INTO dialogs VALUES (1, 1), (2, 0);
             INSERT INTO messages VALUES (1, 0, NULL), (2, 0, NULL);
             INSERT INTO peer_export_policy VALUES (2, 7);",
        )?;
        salvage_into(&source, &mut target)?;
        assert_eq!(
            target.query_row("SELECT count(*), min(peer_id) FROM messages", [], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
            })?,
            (1, 1)
        );
        assert_eq!(
            target.query_row(
                "SELECT policy FROM peer_export_policy WHERE peer_id = 2",
                [],
                |r| r.get::<_, i64>(0)
            )?,
            7
        );
        Ok(())
    }

    #[tokio::test]
    async fn two_slot_real_files_remain_isolated_through_session_cache_and_slot_wipe() {
        use grammers_session::Session;
        use grammers_session::types::{PeerAuth, PeerId, PeerInfo};

        let root = std::env::temp_dir().join(format!(
            "project_alpha-two-slot-isolation-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let dir_a = root.join("slot-1");
        let dir_b = root.join("slot-10");
        std::fs::create_dir_all(&dir_a).unwrap();
        std::fs::create_dir_all(&dir_b).unwrap();

        let path_a = dir_a.join("project_alpha.db");
        let path_b = dir_b.join("project_alpha.db");
        let db_a = open(&path_a).unwrap();
        let db_b = open(&path_b).unwrap();
        let sess_a = crate::store::session::SqliteSession::load(Arc::clone(&db_a)).unwrap();
        let sess_b = crate::store::session::SqliteSession::load(Arc::clone(&db_b)).unwrap();

        // Seed distinct sentinels in each slot (same peer_id=77 to verify strict slot isolation).
        sess_a
            .cache_peer(PeerInfo::User {
                id: 77,
                auth: Some(PeerAuth::from_hash(111_111)),
                bot: Some(false),
                is_self: Some(false),
            })
            .await
            .unwrap();
        sess_b
            .cache_peer(PeerInfo::User {
                id: 77,
                auth: Some(PeerAuth::from_hash(222_222)),
                bot: Some(false),
                is_self: Some(false),
            })
            .await
            .unwrap();
        {
            let conn_a = db_a.lock().unwrap();
            conn_a
                .execute(
                    "INSERT INTO dialogs (position, peer_id, kind, title, last_text, last_date, last_outgoing, unread, pinned, archived, read_outbox, unread_reactions, last_id, muted, contact, bot)
                     VALUES (0, 77, 'user', 'SENTINEL_A', 'secret-a', 100, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0)",
                    [],
                )
                .unwrap();
            conn_a
                .execute(
                    "INSERT INTO messages (peer_id, id, sender_id, sender_name, date, text, kind, outgoing, edited, image_w, image_h, file_name, file_size, playable, reactions, entities, duration, ephemeral, deleted)
                     VALUES (77, 1, 77, 'AliceA', 100, 'BODY_SENTINEL_A', 'text', 0, 0, 0, 0, '', 0, 0, '[]', '[]', 0, 0, 0)",
                    [],
                )
                .unwrap();
        }
        {
            let conn_b = db_b.lock().unwrap();
            conn_b
                .execute(
                    "INSERT INTO dialogs (position, peer_id, kind, title, last_text, last_date, last_outgoing, unread, pinned, archived, read_outbox, unread_reactions, last_id, muted, contact, bot)
                     VALUES (0, 77, 'user', 'SENTINEL_B', 'keep-b', 200, 0, 2, 0, 0, 0, 0, 1, 0, 0, 0)",
                    [],
                )
                .unwrap();
            conn_b
                .execute(
                    "INSERT INTO messages (peer_id, id, sender_id, sender_name, date, text, kind, outgoing, edited, image_w, image_h, file_name, file_size, playable, reactions, entities, duration, ephemeral, deleted)
                     VALUES (77, 1, 77, 'BobB', 200, 'BODY_SENTINEL_B', 'text', 0, 0, 0, 0, '', 0, 0, '[]', '[]', 0, 0, 0)",
                    [],
                )
                .unwrap();
        }

        // Verify distinct session caches before wipe.
        assert_eq!(
            sess_a
                .peer(PeerId::user(77).unwrap())
                .await
                .unwrap()
                .and_then(|p| p.auth()),
            Some(PeerAuth::from_hash(111_111))
        );
        assert_eq!(
            sess_b
                .peer(PeerId::user(77).unwrap())
                .await
                .unwrap()
                .and_then(|p| p.auth()),
            Some(PeerAuth::from_hash(222_222))
        );

        // Tear down and wipe slot-1 completely (DB + WAL/SHM sidecars).
        drop(sess_a);
        drop(db_a);
        std::fs::remove_dir_all(&dir_a).unwrap();
        assert!(!dir_a.exists());

        // Reopen slot-10 fresh and prove 100% of slot-10 data survived untouched.
        drop(sess_b);
        drop(db_b);
        let db_b_reopened = open(&path_b).unwrap();
        let sess_b_reopened =
            crate::store::session::SqliteSession::load(Arc::clone(&db_b_reopened)).unwrap();
        assert_eq!(
            sess_b_reopened
                .peer(PeerId::user(77).unwrap())
                .await
                .unwrap()
                .and_then(|p| p.auth()),
            Some(PeerAuth::from_hash(222_222))
        );
        let (title, body): (String, String) = {
            let conn = db_b_reopened.lock().unwrap();
            assert!(is_healthy(&conn));
            conn.query_row(
                "SELECT d.title, m.text FROM dialogs d JOIN messages m ON m.peer_id = d.peer_id WHERE d.peer_id = 77",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap()
        };
        assert_eq!(title, "SENTINEL_B");
        assert_eq!(body, "BODY_SENTINEL_B");

        drop(sess_b_reopened);
        drop(db_b_reopened);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn wal_multi_connection_contention_and_open_light_reader_do_not_corrupt() {
        let dir = std::env::temp_dir().join(format!(
            "project_alpha-wal-contention-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("project_alpha.db");

        let writer_db = open(&path).unwrap();
        {
            let conn = writer_db.lock().unwrap();
            let mode: String = conn
                .query_row("PRAGMA journal_mode", [], |r| r.get(0))
                .unwrap();
            assert_eq!(mode.to_ascii_lowercase(), "wal");
        }

        let tx_open = Arc::new(std::sync::Barrier::new(2));
        let reader_checked_mid_tx = Arc::new(std::sync::Barrier::new(2));
        let tx_committed = Arc::new(std::sync::Barrier::new(2));

        let reader_path = path.clone();
        let r_open = Arc::clone(&tx_open);
        let r_mid = Arc::clone(&reader_checked_mid_tx);
        let r_done = Arc::clone(&tx_committed);
        let reader_handle = std::thread::spawn(move || {
            let light = open_light(&reader_path).unwrap();
            // Wait until the writer has an uncommitted WAL transaction open.
            r_open.wait();
            let mid_count: i64 = light
                .lock()
                .unwrap()
                .query_row("SELECT COUNT(*) FROM dialogs", [], |r| r.get(0))
                .unwrap();
            // Uncommitted rows must NOT be visible to the concurrent WAL reader.
            assert_eq!(mid_count, 10);
            r_mid.wait();

            // Wait until the writer commits the second batch, then read committed state.
            r_done.wait();
            let final_count: i64 = light
                .lock()
                .unwrap()
                .query_row("SELECT COUNT(*) FROM dialogs", [], |r| r.get(0))
                .unwrap();
            assert_eq!(final_count, 50);
            final_count
        });

        // Commit initial 10 rows before opening the held WAL transaction.
        {
            let mut conn = writer_db.lock().unwrap();
            let tx = conn.transaction().unwrap();
            for i in 1..=10i64 {
                tx.execute(
                    "INSERT INTO dialogs (position, peer_id, kind, title, last_text, last_date, last_outgoing, unread, pinned, archived, read_outbox, unread_reactions, last_id, muted, contact, bot)
                     VALUES (?1, ?1, 'user', ?2, 'wal', ?1, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0)",
                    rusqlite::params![i, format!("Peer {i}")],
                )
                .unwrap();
            }
            tx.commit().unwrap();
        }

        // Hold an open write transaction while open_light queries concurrently.
        {
            let mut conn = writer_db.lock().unwrap();
            let tx = conn.transaction().unwrap();
            for i in 11..=50i64 {
                tx.execute(
                    "INSERT INTO dialogs (position, peer_id, kind, title, last_text, last_date, last_outgoing, unread, pinned, archived, read_outbox, unread_reactions, last_id, muted, contact, bot)
                     VALUES (?1, ?1, 'user', ?2, 'wal', ?1, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0)",
                    rusqlite::params![i, format!("Peer {i}")],
                )
                .unwrap();
            }
            tx_open.wait();
            reader_checked_mid_tx.wait();
            tx.commit().unwrap();
            tx_committed.wait();
        }

        let observed = reader_handle.join().expect("open_light reader panicked");
        assert_eq!(observed, 50);
        {
            let conn = writer_db.lock().unwrap();
            assert!(is_healthy(&conn));
            let total: i64 = conn
                .query_row("SELECT COUNT(*) FROM dialogs", [], |r| r.get(0))
                .unwrap();
            assert_eq!(total, 50);
        }
        drop(writer_db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rolled_back_transaction_leaves_no_partial_state_after_reopen() {
        let dir =
            std::env::temp_dir().join(format!("project_alpha-tx-rollback-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("project_alpha.db");

        {
            let db = open(&path).unwrap();
            let mut conn = db.lock().unwrap();
            conn.execute(
                "INSERT INTO dialogs (position, peer_id, kind, title, last_text, last_date, last_outgoing, unread, pinned, archived, read_outbox, unread_reactions, last_id, muted, contact, bot)
                 VALUES (1, 1, 'user', 'Committed', 'ok', 10, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0)",
                [],
            )
            .unwrap();
            {
                let tx = conn.transaction().unwrap();
                tx.execute(
                    "INSERT INTO dialogs (position, peer_id, kind, title, last_text, last_date, last_outgoing, unread, pinned, archived, read_outbox, unread_reactions, last_id, muted, contact, bot)
                     VALUES (2, 2, 'user', 'Aborted', 'bad', 20, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0)",
                    [],
                )
                .unwrap();
                // Drop tx without commit -> automatic rollback.
            }
        }

        let reopened = open(&path).unwrap();
        let conn = reopened.lock().unwrap();
        assert!(is_healthy(&conn));
        let ids: Vec<i64> = conn
            .prepare("SELECT peer_id FROM dialogs ORDER BY peer_id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(ids, vec![1]);
        drop(conn);
        drop(reopened);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
