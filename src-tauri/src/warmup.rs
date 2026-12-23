//! Bounded speculative work. Local warmup never acquires Telegram handles.
use crate::{
    error::UiError,
    store::{self, Db, chats::MessageRow},
};
#[cfg(test)]
use rusqlite::Connection;
use std::{
    collections::{HashMap, VecDeque},
    io::Read,
    path::Path,
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::Instant,
};

pub const MAX_WARM_CHATS: usize = 3;
pub const WARM_MESSAGES: usize = 20;
const MAX_WARM_BYTES: usize = 512 * 1024;
type Key = (String, u64, i64);

#[derive(Clone, Copy, PartialEq, Eq)]
struct Revision {
    external: i64,
    writes: u64,
}
fn revision(db: &Db) -> rusqlite::Result<Revision> {
    let (external, writes) = db.change_revision()?;
    Ok(Revision { external, writes })
}
struct Entry {
    key: Key,
    db: Weak<store::Database>,
    revision: Revision,
    rows: Vec<MessageRow>,
    bytes: usize,
}
#[derive(Default)]
pub struct OfflineWarmup {
    entries: VecDeque<Entry>,
    bytes: usize,
    jobs: HashMap<String, (u64, Arc<()>)>,
}
impl OfflineWarmup {
    pub fn forget_slot(&mut self, slot: &str) {
        self.jobs.remove(slot);
        self.entries.retain(|entry| entry.key.0 != slot);
        self.bytes = self.entries.iter().map(|entry| entry.bytes).sum();
    }
    pub fn clear(&mut self) {
        // A trim must invalidate readers that are already in flight. They
        // re-check this map before publishing, so clearing it prevents a
        // completed read from repopulating the cache immediately after the
        // idle sweep.
        self.jobs.clear();
        self.entries.clear();
        self.entries.shrink_to_fit();
        self.bytes = 0;
    }
    fn insert(
        &mut self,
        key: Key,
        db: &Db,
        revision: Revision,
        rows: Vec<MessageRow>,
    ) -> rusqlite::Result<()> {
        // JSON plus twice its length conservatively covers strings/Vec capacity;
        // include the inline Rust structs as well. Oversized chats are skipped.
        let bytes = serde_json::to_vec(&rows)
            .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?
            .len()
            .saturating_mul(2)
            .saturating_add(rows.len() * std::mem::size_of::<MessageRow>());
        if bytes > MAX_WARM_BYTES {
            return Ok(());
        }
        self.entries.retain(|entry| entry.key != key);
        self.bytes = self.entries.iter().map(|entry| entry.bytes).sum();
        while self.entries.len() >= MAX_WARM_CHATS || self.bytes + bytes > MAX_WARM_BYTES {
            let Some(oldest) = self.entries.pop_front() else {
                break;
            };
            self.bytes = self.bytes.saturating_sub(oldest.bytes);
        }
        self.entries.push_back(Entry {
            key,
            db: Arc::downgrade(db),
            revision,
            rows,
            bytes,
        });
        self.bytes += bytes;
        Ok(())
    }
    pub fn get(
        &mut self,
        slot: &str,
        generation: u64,
        peer: i64,
        db: &Db,
        limit: usize,
    ) -> Option<Vec<MessageRow>> {
        if limit > WARM_MESSAGES {
            return None;
        }
        let pos = self
            .entries
            .iter()
            .position(|entry| entry.key == (slot.to_owned(), generation, peer))?;
        let entry = self.entries.remove(pos)?;
        self.bytes = self.bytes.saturating_sub(entry.bytes);
        // Weak identity prevents pointer reuse and reopening a sleeping DB from
        // accidentally validating a snapshot. Compare revisions sampled from
        // the shared writer connection: reader-local data_version counters are
        // independent and can coincidentally match after different commits.
        if !entry.db.ptr_eq(&Arc::downgrade(db)) || revision(db).ok() != Some(entry.revision) {
            return None;
        }
        let rows = entry.rows.iter().take(limit).cloned().collect();
        self.bytes += entry.bytes;
        self.entries.push_back(entry);
        Some(rows)
    }
}

pub fn schedule(
    cache: Arc<Mutex<OfflineWarmup>>,
    db: Db,
    slot: String,
    generation: u64,
    peers: Vec<i64>,
) {
    let token = {
        let mut cache = cache.lock().unwrap_or_else(|e| e.into_inner());
        let token = Arc::new(());
        cache
            .jobs
            .insert(slot.clone(), (generation, Arc::clone(&token)));
        Arc::downgrade(&token)
    };
    tauri::async_runtime::spawn(async move {
        // Yield to first paint and foreground DB work; one small read at a time.
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        for peer in peers.into_iter().take(MAX_WARM_CHATS) {
            let cache = Arc::clone(&cache);
            let db_for_read = Arc::clone(&db);
            let slot = slot.clone();
            let token = token.clone();
            let _ = store::with_db_read_async(&db, move |conn| {
                let current = |cache: &OfflineWarmup| {
                    cache.jobs.get(&slot).is_some_and(|(job_generation, live)| {
                        *job_generation == generation && token.ptr_eq(&Arc::downgrade(live))
                    })
                };
                if !current(&cache.lock().unwrap_or_else(|e| e.into_inner())) {
                    return Ok(());
                }
                let before = revision(&db_for_read)?;
                let rows = store::chats::load_messages(conn, peer, None, WARM_MESSAGES)?;
                let after = revision(&db_for_read)?;
                // The WAL read is one snapshot. If a writer committed while it
                // was being prepared, do not tag that snapshot with a newer
                // revision and accidentally make it look current.
                if before != after {
                    return Ok(());
                }
                let mut cache = cache.lock().unwrap_or_else(|e| e.into_inner());
                if current(&cache) {
                    cache.insert((slot, generation, peer), &db_for_read, after, rows)?;
                }
                Ok(())
            })
            .await;
            tokio::task::yield_now().await;
        }
    });
}

/// Warm at most four existing thumbnail files. No stream URL, file download,
/// account wake, TTL preservation, or readHistory is involved.
pub fn touch_local_thumbs(root: &Path, rows: &[MessageRow]) {
    let dir = root.join("messages");
    if std::fs::symlink_metadata(&dir).map_or(true, |meta| crate::tg::is_link(&meta)) {
        return;
    }
    let mut count = 0;
    let mut buffer = [0_u8; 16 * 1024];
    for row in rows.iter().filter(|row| thumbnail_eligible(row)) {
        for ext in ["jpg", "webp"] {
            let path = dir.join(format!("{}_{}.{}", row.peer_id, row.id, ext));
            if std::fs::symlink_metadata(&path)
                .map_or(true, |meta| !meta.is_file() || crate::tg::is_link(&meta))
            {
                continue;
            }
            if let Ok(file) = std::fs::File::open(path) {
                let mut file = file.take(256 * 1024);
                while file.read(&mut buffer).is_ok_and(|n| n > 0) {}
                count += 1;
            }
            break;
        }
        if count == 4 {
            break;
        }
    }
}
pub fn thumbnail_eligible(row: &MessageRow) -> bool {
    !row.deleted
        && !row.ephemeral
        && !row.media_spoiler
        && matches!(row.kind.as_str(), "photo" | "video" | "round")
}

pub(crate) fn preload_network_blocked(
    network_allowed: bool,
    streamer_mode: bool,
    ghost_read: bool,
    ghost_typing: bool,
    ghost_online: bool,
    spoiler_chat: bool,
) -> bool {
    !network_allowed || streamer_mode || ghost_read || ghost_typing || ghost_online || spoiler_chat
}

pub struct Preloads {
    jobs: Mutex<HashMap<(String, String), Arc<Cancel>>>,
    pub permits: tokio::sync::Semaphore,
}
pub struct Cancel {
    stopped: AtomicBool,
    notify: tokio::sync::Notify,
    created: Instant,
}
impl Cancel {
    fn new() -> Self {
        Self {
            stopped: AtomicBool::new(false),
            notify: tokio::sync::Notify::new(),
            created: Instant::now(),
        }
    }
    fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
        self.notify.notify_one();
    }
    pub async fn cancelled(&self) {
        if !self.stopped.load(Ordering::Acquire) {
            self.notify.notified().await;
        }
    }
}
impl Preloads {
    pub fn new() -> Self {
        Self {
            jobs: Mutex::new(HashMap::new()),
            permits: tokio::sync::Semaphore::new(2),
        }
    }
    pub fn begin(&self, slot: &str, id: &str) -> Result<Arc<Cancel>, UiError> {
        if id.is_empty()
            || id.len() > 80
            || !id
                .bytes()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == b'-')
        {
            return Err(UiError::new("PRELOAD_ID_INVALID", "invalid preload id"));
        }
        let mut jobs = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
        jobs.retain(|_, job| Arc::strong_count(job) > 1 || job.created.elapsed().as_secs() < 60);
        if jobs.len() >= 256 && !jobs.contains_key(&(slot.to_owned(), id.to_owned())) {
            return Err(UiError::new("PRELOAD_BUSY", "preload queue is full"));
        }
        Ok(Arc::clone(
            jobs.entry((slot.to_owned(), id.to_owned()))
                .or_insert_with(|| Arc::new(Cancel::new())),
        ))
    }
    pub fn cancel(&self, slot: &str, id: &str) -> Result<(), UiError> {
        self.begin(slot, id)?.stop();
        Ok(())
    }
    pub fn finish(&self, slot: &str, id: &str) {
        self.jobs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&(slot.to_owned(), id.to_owned()));
    }
    pub fn forget_slot(&self, slot: &str) {
        self.jobs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|(s, _), job| {
                if s == slot {
                    job.stop();
                    false
                } else {
                    true
                }
            });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file_db(name: &str) -> (std::path::PathBuf, Db) {
        let root = std::env::temp_dir().join(format!(
            "project_alpha-warmup-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let db = store::open(root.join("account.sqlite")).unwrap();
        (root, db)
    }

    fn insert(cache: &mut OfflineWarmup, db: &Db, slot: &str, generation: u64, peer: i64) {
        cache
            .insert(
                (slot.to_owned(), generation, peer),
                db,
                revision(db).unwrap(),
                vec![row(1)],
            )
            .unwrap();
    }

    fn row(id: i32) -> MessageRow {
        MessageRow {
            id,
            peer_id: 7,
            sender_id: None,
            sender_name: String::new(),
            date: 1,
            text: "cached".into(),
            kind: "photo".into(),
            outgoing: false,
            edited: false,
            edit_date: None,
            image_w: 10,
            image_h: 10,
            file_name: String::new(),
            file_size: 0,
            playable: false,
            duration: 0,
            grouped_id: None,
            reactions: Vec::new(),
            reply_to_id: None,
            entities: Vec::new(),
            web: None,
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
            export_protected: None,
            topic_id: None,
            service: None,
            media_spoiler: false,
            todo: None,
        }
    }

    #[test]
    fn warmup_is_lru_bounded_and_checks_database_identity_and_writes() {
        let (root, db) = file_db("lru");
        let mut cache = OfflineWarmup::default();
        for peer in 1..=MAX_WARM_CHATS as i64 {
            insert(&mut cache, &db, "111", 1, peer);
        }
        assert!(cache.get("111", 1, 1, &db, WARM_MESSAGES).is_some());
        insert(&mut cache, &db, "111", 1, 7);
        assert!(
            cache.get("111", 1, 2, &db, WARM_MESSAGES).is_none(),
            "least recently used chat is evicted"
        );
        assert_eq!(cache.entries.len(), MAX_WARM_CHATS);
        assert!(cache.bytes <= MAX_WARM_BYTES);
        assert!(cache.get("222", 1, 1, &db, WARM_MESSAGES).is_none());
        assert!(cache.get("111", 2, 1, &db, WARM_MESSAGES).is_none());
        let reopened = store::open(root.join("account.sqlite")).unwrap();
        assert!(cache.get("111", 1, 1, &reopened, WARM_MESSAGES).is_none());
        db.lock()
            .unwrap()
            .execute("INSERT INTO dc_home (dc_id) VALUES (7)", [])
            .unwrap();
        assert!(
            cache.get("111", 1, 7, &db, WARM_MESSAGES).is_none(),
            "writes on the shared writer invalidate snapshots"
        );
        drop(db);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn warmup_revision_detects_commits_from_other_sqlite_connections() {
        let (root, db) = file_db("external-write");
        let mut cache = OfflineWarmup::default();
        insert(&mut cache, &db, "111", 1, 7);
        assert!(cache.get("111", 1, 7, &db, WARM_MESSAGES).is_some());

        // Round-robin reader-local data_version values are not comparable.
        // Sampling both counters from the shared writer must still see this
        // commit made by another connection.
        let external = Connection::open(root.join("account.sqlite")).unwrap();
        external
            .execute("INSERT INTO dc_home (dc_id) VALUES (8)", [])
            .unwrap();
        assert!(cache.get("111", 1, 7, &db, WARM_MESSAGES).is_none());

        drop(external);
        drop(db);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn warmup_skips_oversized_chats_and_forgets_a_retired_slot() {
        let (root, db) = file_db("forget-slot");
        let mut cache = OfflineWarmup::default();
        let mut large = row(1);
        large.text = "x".repeat(MAX_WARM_BYTES);
        cache
            .insert(
                ("111".into(), 1, 1),
                &db,
                revision(&db).unwrap(),
                vec![large],
            )
            .unwrap();
        assert!(cache.entries.is_empty());
        insert(&mut cache, &db, "111", 1, 1);
        insert(&mut cache, &db, "222", 1, 1);
        cache.jobs.insert("111".into(), (1, Arc::new(())));
        cache.forget_slot("111");
        assert!(!cache.jobs.contains_key("111"));
        assert!(cache.get("111", 1, 1, &db, WARM_MESSAGES).is_none());
        assert!(cache.get("222", 1, 1, &db, WARM_MESSAGES).is_some());
        cache.jobs.insert("222".into(), (1, Arc::new(())));
        cache.clear();
        assert!(cache.entries.is_empty());
        assert_eq!(cache.bytes, 0);
        assert!(cache.jobs.is_empty());
        drop(db);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn warmup_never_fetches_protected_or_sensitive_thumbnails() {
        let mut message = row(1);
        assert!(thumbnail_eligible(&message));
        message.deleted = true;
        assert!(!thumbnail_eligible(&message));
        message.deleted = false;
        message.ephemeral = true;
        assert!(!thumbnail_eligible(&message));
        message.ephemeral = false;
        message.media_spoiler = true;
        assert!(!thumbnail_eligible(&message));
    }

    #[test]
    fn speculative_thumbnail_network_work_obeys_privacy_and_streamer_policy() {
        let allowed = || preload_network_blocked(true, false, false, false, false, false);
        assert!(!allowed());
        assert!(preload_network_blocked(false, false, false, false, false, false));
        assert!(preload_network_blocked(true, true, false, false, false, false));
        assert!(preload_network_blocked(true, false, true, false, false, false));
        assert!(preload_network_blocked(true, false, false, true, false, false));
        assert!(preload_network_blocked(true, false, false, false, true, false));
        assert!(preload_network_blocked(true, false, false, false, false, true));
    }

    #[tokio::test]
    async fn warmup_preload_cancel_arriving_first_is_retained_and_slot_scoped() {
        let preloads = Preloads::new();
        preloads.cancel("111", "request-1").unwrap();
        let cancelled = preloads.begin("111", "request-1").unwrap();
        tokio::time::timeout(std::time::Duration::from_millis(50), cancelled.cancelled())
            .await
            .unwrap();
        let other = preloads.begin("222", "request-1").unwrap();
        assert!(!other.stopped.load(Ordering::Acquire));
        assert!(preloads.begin("111", "../bad").is_err());
        preloads.forget_slot("222");
        assert!(other.stopped.load(Ordering::Acquire));
        preloads.finish("111", "request-1");
        assert!(preloads.jobs.lock().unwrap().is_empty());
    }
}
