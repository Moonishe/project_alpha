//! `grammers_session::Session` on top of rusqlite.
//!
//! A port of grammers' built-in `SqliteSession` (same tables, same semantics),
//! which cannot be used directly because it links libsql. Every operation is a
//! short synchronous query, so the returned futures are already resolved.

use std::collections::HashMap;
use std::fmt;
use std::future::ready;
use std::net::{AddrParseError, Ipv4Addr, Ipv6Addr, SocketAddrV4, SocketAddrV6};
use std::sync::{Mutex, MutexGuard};

use grammers_session::types::{
    ChannelKind, ChannelState, DcOption, PeerAuth, PeerId, PeerInfo, PeerKind, UpdateState,
    UpdatesState,
};
use grammers_session::{BoxFuture, Session};
use rusqlite::{Connection, OptionalExtension, params};

use super::Db;

/// The datacenter a fresh session talks to before Telegram redirects it.
const DEFAULT_DC: i32 = 2;

/// Statically known production datacenters (from `help.getConfig`), used until
/// the session learns the current addresses.
fn known_dc_options() -> [DcOption; 5] {
    let dc = |id, v4: [u8; 4], v6: [u16; 8]| DcOption {
        id,
        ipv4: SocketAddrV4::new(Ipv4Addr::from(v4), 443),
        ipv6: SocketAddrV6::new(Ipv6Addr::from(v6), 443, 0, 0),
        auth_key: None,
    };
    [
        dc(
            1,
            [149, 154, 175, 53],
            [0x2001, 0xb28, 0xf23d, 0xf001, 0, 0, 0, 0xa],
        ),
        dc(
            2,
            [149, 154, 167, 41],
            [0x2001, 0x67c, 0x4e8, 0xf002, 0, 0, 0, 0xa],
        ),
        dc(
            3,
            [149, 154, 175, 100],
            [0x2001, 0xb28, 0xf23d, 0xf003, 0, 0, 0, 0xa],
        ),
        dc(
            4,
            [149, 154, 167, 92],
            [0x2001, 0x67c, 0x4e8, 0xf004, 0, 0, 0, 0xa],
        ),
        dc(
            5,
            [91, 108, 56, 104],
            [0x2001, 0xb28, 0xf23f, 0xf005, 0, 0, 0, 0xa],
        ),
    ]
}

// Bit layout of `peer_info.subtype`, shared with grammers' own storage.
const USER_SELF: u8 = 1;
const USER_BOT: u8 = 2;
const MEGAGROUP: u8 = 4;
const BROADCAST: u8 = 8;
const GIGAGROUP: u8 = 12;
const COMMUNITY: u8 = 16;

#[derive(Debug)]
pub enum SessionError {
    Poisoned,
    AddrParse(AddrParseError),
    Sql(rusqlite::Error),
    InvalidAuthKeyLength(usize),
}

impl std::error::Error for SessionError {}

impl fmt::Display for SessionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Poisoned => write!(f, "session lock is poisoned"),
            Self::AddrParse(err) => write!(f, "invalid socket address in session: {err}"),
            Self::Sql(err) => write!(f, "session storage: {err}"),
            Self::InvalidAuthKeyLength(len) => {
                write!(f, "invalid auth_key length: expected 256, got {len}")
            }
        }
    }
}

impl From<AddrParseError> for SessionError {
    fn from(err: AddrParseError) -> Self {
        Self::AddrParse(err)
    }
}

impl From<rusqlite::Error> for SessionError {
    fn from(err: rusqlite::Error) -> Self {
        Self::Sql(err)
    }
}

type Result<T> = std::result::Result<T, SessionError>;

/// `home_dc_id` and `dc_option` are called on every request, so they are
/// served from memory. Peers join them: `resolve_peer` runs for every
/// picture, avatar and send, and a database round-trip per call is pure
/// overhead. The peer cache is write-through and holds the MERGED entries
/// (a partial update must not lose a known access hash); unknown peers are
/// never cached as `None`, so a later `cache_peers` still resolves them.
/// The peer cache is write-through and the DB resolves any miss, so it can be
/// bounded: a long-lived tray session in busy groups otherwise accumulates
/// every user it ever sees (tens of MB per account, never freed).
const PEER_CACHE_CAP: usize = 1_000;

struct Cache {
    home_dc: i32,
    dc_options: HashMap<i32, DcOption>,
    peers: HashMap<i64, PeerInfo>,
    /// Insertion order for FIFO eviction of `peers` (unique ids).
    peer_order: std::collections::VecDeque<i64>,
    self_id: Option<i64>,
}

impl Cache {
    /// Write-through insert with a FIFO bound. Evicted peers re-resolve from
    /// the DB on the next lookup, so eviction loses nothing.
    fn insert_peer(&mut self, id: i64, info: PeerInfo) {
        if !self.peers.contains_key(&id) {
            self.peer_order.push_back(id);
        }
        self.peers.insert(id, info);
        while self.peers.len() > PEER_CACHE_CAP {
            match self.peer_order.pop_front() {
                Some(old) => {
                    self.peers.remove(&old);
                }
                None => break,
            }
        }
    }
}

pub struct SqliteSession {
    db: Db,
    cache: Mutex<Cache>,
    #[cfg(test)]
    peer_cache_barrier: Option<std::sync::Arc<(std::sync::Barrier, std::sync::Barrier)>>,
}

impl SqliteSession {
    pub fn load(db: Db) -> Result<Self> {
        let cache = {
            let conn = db.lock().map_err(|_| SessionError::Poisoned)?;
            read_cache(&conn)?
        };
        Ok(Self {
            db,
            cache: Mutex::new(cache),
            #[cfg(test)]
            peer_cache_barrier: None,
        })
    }

    /// Whether this session ever finished a login: an auth key was stored for
    /// some DC. Read locally, no network involved — used to tell "an account
    /// that is offline right now" from "nobody ever logged in here".
    pub fn has_auth_key(&self) -> bool {
        self.cache
            .lock()
            .map(|cache| cache.dc_options.values().any(|dc| dc.auth_key.is_some()))
            .unwrap_or(false)
    }

    /// Releases cached in-memory peers while keeping persistent DB rows intact.
    pub fn shrink_memory(&self) {
        if let Ok(mut cache) = self.cache.lock() {
            cache.peers.clear();
            cache.peers.shrink_to_fit();
            cache.peer_order.clear();
            cache.peer_order.shrink_to_fit();
        }
    }

    /// Forgets the account: authorization keys, cached peers, update state
    /// and every cached dialog and message.
    /// The caller must have torn down every connection using this session.
    // Test seam: production forget/logout erases the whole account directory.
    #[cfg(test)]
    pub fn wipe(&self) -> Result<()> {
        self.conn()?.execute_batch(
            "BEGIN;
             DELETE FROM dc_home;
             DELETE FROM dc_option;
             DELETE FROM dc_salt;
             DELETE FROM peer_info;
             DELETE FROM update_state;
             DELETE FROM channel_state;
             DELETE FROM dialogs;
             DELETE FROM outbox_watermarks;
             DELETE FROM messages;
             COMMIT;",
        )?;
        let mut cache = self.cache()?;
        cache.home_dc = DEFAULT_DC;
        cache.dc_options.clear();
        cache.peers.clear();
        cache.peer_order.clear();
        cache.self_id = None;
        Ok(())
    }

    fn conn(&self) -> Result<MutexGuard<'_, Connection>> {
        self.db.lock().map_err(|_| SessionError::Poisoned)
    }

    fn cache(&self) -> Result<MutexGuard<'_, Cache>> {
        self.cache.lock().map_err(|_| SessionError::Poisoned)
    }

    fn store_home_dc(&self, dc_id: i32) -> Result<()> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM dc_home", [])?;
        tx.execute("INSERT INTO dc_home VALUES (?1)", [dc_id])?;
        tx.commit()?;
        // The connection guard stays held through the write-through cache
        // update, matching store_peers' conn→cache lock order. On any SQL or
        // commit error the old memory value remains authoritative too.
        self.cache()?.home_dc = dc_id;
        Ok(())
    }

    fn store_dc_option(&self, dc_option: &DcOption) -> Result<()> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT OR REPLACE INTO dc_option VALUES (?1, ?2, ?3, ?4)",
            params![
                dc_option.id,
                dc_option.ipv4.to_string(),
                dc_option.ipv6.to_string(),
                dc_option.auth_key.as_ref().map(|key| key.as_slice()),
            ],
        )?;
        tx.commit()?;
        self.cache()?
            .dc_options
            .insert(dc_option.id, dc_option.clone());
        Ok(())
    }

    fn store_peers(&self, peers: &[PeerInfo]) -> Result<()> {
        // Phase 1 — cache lock ONLY, never conn. First fold intra-batch
        // duplicates per numeric id, then drop peers whose merge would not
        // change a persistent column.
        //
        // Folding FIRST keeps the filter honest: the batch is judged against
        // the cache as a whole, with last-Some-wins per field exactly like the
        // sequential phase-2 merge. Filtering each copy separately could mark
        // the first copy dirty and the last one clean, writing a value BASE's
        // sequential merge would never have left behind.
        //
        // The cache holds write-through MERGED entries and normally matches the
        // committed row; it can lag the DB for the short window where another
        // writer has committed but has not yet filled the cache (the conn guard
        // is held through that fill). Dropping a peer that merges clean against
        // the lagging cache skips a write that would only restate the cached
        // values: it never removes a column value, and under a lagging cache it
        // even avoids clobbering a newer value another writer committed. The
        // cache guard is released before conn is locked, preserving the strict
        // conn→cache order (no cache→conn nesting anywhere).
        let mut conn = self.conn()?;
        let dirty: Vec<PeerInfo> = {
            let cache = self.cache()?;
            let mut folded: Vec<PeerInfo> = Vec::with_capacity(peers.len());
            let mut slots: HashMap<i64, usize> = HashMap::new();
            for peer in peers {
                let Some(id) = peer.id().bot_api_dialog_id() else {
                    // No numeric key to fold on (self-user sentinel): keep
                    // every copy on the original path.
                    folded.push(peer.clone());
                    continue;
                };
                match slots.get(&id) {
                    Some(&at) => {
                        folded[at].extend_info(peer);
                    }
                    None => {
                        slots.insert(id, folded.len());
                        folded.push(peer.clone());
                    }
                }
            }
            folded
                .iter()
                .filter(|peer| {
                    let peer = *peer;
                    let Some(id) = peer.id().bot_api_dialog_id() else {
                        // No numeric id (self-user sentinel): keep the original
                        // path so phase 2 resolves it exactly as before.
                        return true;
                    };
                    match cache.peers.get(&id) {
                        // Absent from the cache: must resolve and write through.
                        None => true,
                        Some(existing) => {
                            // self_id must always track a self peer, even when
                            // the row itself would not change.
                            if matches!(
                                peer,
                                PeerInfo::User {
                                    is_self: Some(true),
                                    ..
                                }
                            ) && cache.self_id != Some(id)
                            {
                                return true;
                            }
                            let mut probe = existing.clone();
                            probe.extend_info(peer);
                            (cache.self_id == Some(id)
                                && matches!(
                                    probe,
                                    PeerInfo::User {
                                        is_self: Some(false),
                                        ..
                                    }
                                ))
                                || !persistent_eq(&probe, existing)
                        }
                    }
                })
                .cloned()
                .collect()
        };
        if dirty.is_empty() {
            return Ok(());
        }

        // Keep the phase-1 connection guard through commit and cache publication.
        let mut merged_list = Vec::with_capacity(dirty.len());
        {
            let tx = conn.transaction()?;
            for peer in &dirty {
                // Fields already known must survive an update that lacks them.
                let existing = read_peer(&tx, peer.id())?;
                let merged = match &existing {
                    Some(existing) => {
                        let mut merged = existing.clone();
                        merged.extend_info(peer);
                        merged
                    }
                    None => peer.clone(),
                };
                // `hash` + `subtype` are the only columns besides peer_id, so
                // when the merge leaves them equal to the stored row the
                // INSERT OR REPLACE would be a no-op: skip the write. Any doubt
                // counts as a change (never skip a real access_hash update).
                let changed = match &existing {
                    Some(before) => !persistent_eq(&merged, before),
                    None => true,
                };
                if changed {
                    write_peer(&tx, &merged)?;
                }
                merged_list.push(merged);
            }
            tx.commit()?;
        }
        // Write-through UNDER the conn guard (conn→cache). self_id is refreshed
        // for every self peer even when its write was skipped above.
        let mut cache = self.cache()?;
        for info in merged_list {
            if let Some(id) = info.id().bot_api_dialog_id() {
                if matches!(
                    info,
                    PeerInfo::User {
                        is_self: Some(true),
                        ..
                    }
                ) {
                    cache.self_id = Some(id);
                } else if cache.self_id == Some(id)
                    && matches!(
                        info,
                        PeerInfo::User {
                            is_self: Some(false),
                            ..
                        }
                    )
                {
                    cache.self_id = None;
                }
                cache.insert_peer(id, info);
            }
        }
        Ok(())
    }

    /// The peer lookup behind `Session::peer`: memory first, database on a
    /// miss. On a miss the connection guard is held from the DB read through
    /// the cache fill (conn→cache, exactly like store_peers), so a concurrent
    /// store_peers cannot commit newer data and then be overwritten by this
    /// older read.
    fn peer_cached(&self, peer: PeerId) -> Result<Option<PeerInfo>> {
        {
            let cache = self.cache()?;
            let key = peer.bot_api_dialog_id().or(cache.self_id);
            if let Some(id) = key {
                if let Some(info) = cache.peers.get(&id) {
                    return Ok(Some(info.clone()));
                }
            }
        }
        let conn = self.conn()?;
        let found = read_peer(&conn, peer)?;
        #[cfg(test)]
        if let Some(barrier) = &self.peer_cache_barrier {
            barrier.0.wait();
            barrier.1.wait();
        }
        if let Some(info) = &found {
            if let Some(id) = info.id().bot_api_dialog_id() {
                let mut cache = self.cache()?;
                if matches!(
                    info,
                    PeerInfo::User {
                        is_self: Some(true),
                        ..
                    }
                ) {
                    cache.self_id = Some(id);
                }
                cache.insert_peer(id, info.clone());
            }
        }
        Ok(found)
    }

    fn load_updates_state(&self) -> Result<UpdatesState> {
        let conn = self.conn()?;
        let mut state = conn
            .query_row(
                "SELECT pts, qts, date, seq FROM update_state LIMIT 1",
                [],
                |row| {
                    Ok(UpdatesState {
                        pts: row.get(0)?,
                        qts: row.get(1)?,
                        date: row.get(2)?,
                        seq: row.get(3)?,
                        channels: Vec::new(),
                    })
                },
            )
            .optional()?
            .unwrap_or_default();
        let mut stmt = conn.prepare("SELECT peer_id, pts FROM channel_state ORDER BY peer_id")?;
        state.channels = stmt
            .query_map([], |row| {
                Ok(ChannelState {
                    id: row.get(0)?,
                    pts: row.get(1)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(state)
    }

    fn store_update_state(&self, update: UpdateState) -> Result<()> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        match update {
            UpdateState::All(state) => {
                tx.execute("DELETE FROM update_state", [])?;
                tx.execute(
                    "INSERT INTO update_state VALUES (?1, ?2, ?3, ?4)",
                    params![state.pts, state.qts, state.date, state.seq],
                )?;
                tx.execute("DELETE FROM channel_state", [])?;
                for channel in state.channels {
                    tx.execute(
                        "INSERT OR REPLACE INTO channel_state VALUES (?1, ?2)",
                        params![channel.id, channel.pts],
                    )?;
                }
            }
            UpdateState::Primary { pts, date, seq } => {
                let updated = tx.execute(
                    "UPDATE update_state SET pts = ?1, date = ?2, seq = ?3",
                    params![pts, date, seq],
                )?;
                if updated == 0 {
                    tx.execute(
                        "INSERT INTO update_state VALUES (?1, 0, ?2, ?3)",
                        params![pts, date, seq],
                    )?;
                }
            }
            UpdateState::Secondary { qts } => {
                let updated = tx.execute("UPDATE update_state SET qts = ?1", [qts])?;
                if updated == 0 {
                    tx.execute("INSERT INTO update_state VALUES (0, ?1, 0, 0)", [qts])?;
                }
            }
            UpdateState::Channel { id, pts } => {
                tx.execute(
                    "INSERT OR REPLACE INTO channel_state VALUES (?1, ?2)",
                    params![id, pts],
                )?;
            }
        }
        Ok(tx.commit()?)
    }
}

/// Writes one update-state advance inside an EXISTING transaction, so the
/// watermark commits — or rolls back — atomically with the batch's cache work
/// (`updates::run`). Same SQL as `store_update_state`, but on the caller's
/// transaction and through `prepare_cached` (every statement is static).
/// `store_update_state` is unchanged and still owns its own transaction for
/// the other callers (the `Session` trait impl).
pub fn write_update_state_in_tx(
    tx: &rusqlite::Transaction,
    state: &UpdateState,
) -> rusqlite::Result<()> {
    match state {
        UpdateState::All(state) => {
            tx.prepare_cached("DELETE FROM update_state")?.execute([])?;
            tx.prepare_cached("INSERT INTO update_state VALUES (?1, ?2, ?3, ?4)")?
                .execute(params![state.pts, state.qts, state.date, state.seq])?;
            tx.prepare_cached("DELETE FROM channel_state")?
                .execute([])?;
            for channel in &state.channels {
                tx.prepare_cached("INSERT OR REPLACE INTO channel_state VALUES (?1, ?2)")?
                    .execute(params![channel.id, channel.pts])?;
            }
        }
        UpdateState::Primary { pts, date, seq } => {
            let updated = tx
                .prepare_cached("UPDATE update_state SET pts = ?1, date = ?2, seq = ?3")?
                .execute(params![pts, date, seq])?;
            if updated == 0 {
                tx.prepare_cached("INSERT INTO update_state VALUES (?1, 0, ?2, ?3)")?
                    .execute(params![pts, date, seq])?;
            }
        }
        UpdateState::Secondary { qts } => {
            let updated = tx
                .prepare_cached("UPDATE update_state SET qts = ?1")?
                .execute([qts])?;
            if updated == 0 {
                tx.prepare_cached("INSERT INTO update_state VALUES (0, ?1, 0, 0)")?
                    .execute([qts])?;
            }
        }
        UpdateState::Channel { id, pts } => {
            tx.prepare_cached("INSERT OR REPLACE INTO channel_state VALUES (?1, ?2)")?
                .execute(params![id, pts])?;
        }
    }
    Ok(())
}

fn read_cache(conn: &Connection) -> Result<Cache> {
    let home_dc = conn
        .query_row("SELECT dc_id FROM dc_home LIMIT 1", [], |row| row.get(0))
        .optional()?
        .unwrap_or(DEFAULT_DC);

    let mut stmt = conn.prepare("SELECT dc_id, ipv4, ipv6, auth_key FROM dc_option")?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, i32>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, Option<Vec<u8>>>(3)?,
        ))
    })?;

    let mut dc_options = HashMap::new();
    for row in rows {
        let (id, ipv4, ipv6, auth_key) = row?;
        let auth_key = match auth_key {
            None => None,
            Some(key) => Some(
                <[u8; 256]>::try_from(key)
                    .map_err(|key| SessionError::InvalidAuthKeyLength(key.len()))?,
            ),
        };
        dc_options.insert(
            id,
            DcOption {
                id,
                ipv4: ipv4.parse()?,
                ipv6: ipv6.parse()?,
                auth_key,
            },
        );
    }
    Ok(Cache {
        home_dc,
        dc_options,
        peers: HashMap::new(),
        peer_order: std::collections::VecDeque::new(),
        self_id: None,
    })
}

fn read_peer(conn: &Connection, peer: PeerId) -> rusqlite::Result<Option<PeerInfo>> {
    let map_row = |row: &rusqlite::Row<'_>| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, Option<i64>>(1)?,
            row.get::<_, Option<i64>>(2)?,
        ))
    };
    let row = match peer.bot_api_dialog_id() {
        Some(peer_id) => conn
            .prepare_cached("SELECT peer_id, hash, subtype FROM peer_info WHERE peer_id = ?1")?
            .query_row([peer_id], map_row)
            .optional()?,
        // `PeerId::self_user()` has no numeric ID: find the row flagged as self.
        None => conn
            .prepare_cached(
                "SELECT peer_id, hash, subtype FROM peer_info WHERE subtype & ?1 LIMIT 1",
            )?
            .query_row([USER_SELF], map_row)
            .optional()?,
    };

    Ok(row.map(|(peer_id, hash, subtype)| {
        let subtype = subtype.and_then(|s| u8::try_from(s).ok());
        let auth = hash.map(PeerAuth::from_hash);
        match peer.kind() {
            // For users the stored dialog ID is the bare ID.
            PeerKind::User => PeerInfo::User {
                id: peer_id,
                auth,
                bot: subtype.map(|s| s & USER_BOT != 0),
                is_self: subtype.map(|s| s & USER_SELF != 0),
            },
            PeerKind::Chat => PeerInfo::Chat {
                id: peer.bare_id().unwrap_or_default(),
            },
            PeerKind::Channel => PeerInfo::Channel {
                id: peer.bare_id().unwrap_or_default(),
                auth,
                kind: subtype.and_then(channel_kind),
            },
        }
    }))
}

fn write_peer(conn: &Connection, peer: &PeerInfo) -> rusqlite::Result<()> {
    let Some(peer_id) = peer.id().bot_api_dialog_id() else {
        return Ok(());
    };
    conn.prepare_cached("INSERT OR REPLACE INTO peer_info VALUES (?1, ?2, ?3)")?
        .execute(params![
            peer_id,
            peer.auth().map(PeerAuth::hash),
            subtype_of(peer)
        ])?;
    Ok(())
}

fn subtype_of(peer: &PeerInfo) -> Option<u8> {
    match peer {
        PeerInfo::User { bot, is_self, .. } => {
            let bits = if bot.unwrap_or_default() { USER_BOT } else { 0 }
                | if is_self.unwrap_or_default() {
                    USER_SELF
                } else {
                    0
                };
            (bits != 0).then_some(bits)
        }
        PeerInfo::Chat { .. } => None,
        PeerInfo::Channel { kind, .. } => kind.map(|kind| match kind {
            ChannelKind::Megagroup => MEGAGROUP,
            ChannelKind::Broadcast => BROADCAST,
            ChannelKind::Gigagroup => GIGAGROUP,
            ChannelKind::Community => COMMUNITY,
        }),
    }
}

/// Whether two peer infos agree on every persistent column of `peer_info`
/// (`hash` = the access hash, and `subtype`). `peer_id` is the row key and is
/// assumed equal. `extend_info` is an or-assign over auth/bot/is_self/kind, and
/// those map onto exactly these two columns, so equality here means a
/// `write_peer` would not change the stored row.
fn persistent_eq(a: &PeerInfo, b: &PeerInfo) -> bool {
    a.auth().map(PeerAuth::hash) == b.auth().map(PeerAuth::hash) && subtype_of(a) == subtype_of(b)
}

fn channel_kind(subtype: u8) -> Option<ChannelKind> {
    if subtype & COMMUNITY != 0 {
        Some(ChannelKind::Community)
    } else if subtype & GIGAGROUP == GIGAGROUP {
        Some(ChannelKind::Gigagroup)
    } else if subtype & BROADCAST != 0 {
        Some(ChannelKind::Broadcast)
    } else if subtype & MEGAGROUP != 0 {
        Some(ChannelKind::Megagroup)
    } else {
        None
    }
}

fn resolved<'a, T: Send + 'a>(value: T) -> BoxFuture<'a, T> {
    Box::pin(ready(value))
}

impl Session for SqliteSession {
    type Error = SessionError;

    fn home_dc_id(&self) -> Result<i32> {
        Ok(self.cache()?.home_dc)
    }

    fn set_home_dc_id(&self, dc_id: i32) -> BoxFuture<'_, Result<()>> {
        resolved(self.store_home_dc(dc_id))
    }

    fn dc_option(&self, dc_id: i32) -> Result<Option<DcOption>> {
        Ok(self.cache()?.dc_options.get(&dc_id).cloned().or_else(|| {
            known_dc_options()
                .into_iter()
                .find(|dc_option| dc_option.id == dc_id)
        }))
    }

    fn set_dc_option(&self, dc_option: &DcOption) -> BoxFuture<'_, Result<()>> {
        resolved(self.store_dc_option(dc_option))
    }

    fn peer(&self, peer: PeerId) -> BoxFuture<'_, Result<Option<PeerInfo>>> {
        resolved(self.peer_cached(peer))
    }

    fn cache_peer(&self, peer: PeerInfo) -> BoxFuture<'_, Result<()>> {
        resolved(self.store_peers(std::slice::from_ref(&peer)))
    }

    fn cache_peers(&self, peers: Vec<PeerInfo>) -> BoxFuture<'_, Result<()>> {
        resolved(self.store_peers(&peers))
    }

    fn updates_state(&self) -> BoxFuture<'_, Result<UpdatesState>> {
        resolved(self.load_updates_state())
    }

    fn set_update_state(&self, update: UpdateState) -> BoxFuture<'_, Result<()>> {
        resolved(self.store_update_state(update))
    }
}

/// Persists the server salt + time offset bound to each DC's authorization key
/// so a reconnect skips the bad-salt round trip (see the vendored
/// `grammers-mtsender` `SaltStore`). Storage is keyed by `(dc_id, auth_key)`:
/// `load` compares the stored key, so a fresh key never inherits an old salt,
/// and `store` overwrites the single per-DC row. Every error is swallowed (best-effort):
/// persistence is an optimization, and a missing/stale salt only costs one
/// self-healing `bad_server_salt` cycle, never correctness.
impl grammers_client::sender::SaltStore for SqliteSession {
    fn load(&self, dc_id: i32, auth_key: &[u8; 256]) -> Option<(i64, i32)> {
        let conn = self.conn().ok()?;
        let mut stmt = conn
            .prepare_cached("SELECT auth_key, salt, time_offset FROM dc_salt WHERE dc_id = ?1")
            .ok()?;
        let (stored_key, salt, time_offset) = stmt
            .query_row([dc_id], |row| {
                Ok((
                    row.get::<_, Vec<u8>>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i32>(2)?,
                ))
            })
            .optional()
            .ok()??;
        (stored_key.as_slice() == auth_key.as_slice()).then_some((salt, time_offset))
    }

    fn store(&self, dc_id: i32, auth_key: &[u8; 256], salt: i64, time_offset: i32) {
        let conn = match self.db.try_lock() {
            Ok(conn) => conn,
            Err(std::sync::TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
            Err(std::sync::TryLockError::WouldBlock) => return,
        };
        if let Ok(mut stmt) = conn.prepare_cached(
            "INSERT OR REPLACE INTO dc_salt (dc_id, auth_key, salt, time_offset) VALUES (?1, ?2, ?3, ?4)",
        ) {
            let _ = stmt.execute(params![dc_id, auth_key.as_slice(), salt, time_offset]);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store;

    fn block_on<F: Future>(future: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(future)
    }

    fn user(id: i64) -> PeerId {
        PeerId::user(id).unwrap()
    }

    #[test]
    fn peer_cache_is_bounded_and_evicts_oldest() {
        let mut cache = super::Cache {
            home_dc: super::DEFAULT_DC,
            dc_options: HashMap::new(),
            peers: HashMap::new(),
            self_id: None,
            peer_order: std::collections::VecDeque::new(),
        };
        for i in 0..(super::PEER_CACHE_CAP as i64 + 1) {
            cache.insert_peer(
                i,
                PeerInfo::User {
                    id: i,
                    auth: None,
                    bot: None,
                    is_self: None,
                },
            );
        }
        assert_eq!(cache.peers.len(), super::PEER_CACHE_CAP);
        assert!(!cache.peers.contains_key(&0), "the oldest peer is evicted");
        assert!(
            cache.peers.contains_key(&(super::PEER_CACHE_CAP as i64)),
            "the newest peer is kept"
        );
    }

    #[test]
    fn evicted_peer_still_resolves_from_the_database() {
        block_on(async {
            let session = SqliteSession::load(store::open(":memory:").unwrap()).unwrap();
            // One more than the cap so the oldest peer (id 1) is FIFO-evicted
            // from memory while every peer stays written through to SQLite.
            let peers: Vec<PeerInfo> = (1..=(super::PEER_CACHE_CAP as i64 + 1))
                .map(|id| PeerInfo::User {
                    id,
                    auth: None,
                    bot: None,
                    is_self: None,
                })
                .collect();
            session.cache_peers(peers).await.unwrap();
            // Proof that the next lookup really takes the database path: the
            // evicted id is absent from memory BEFORE the call (a lookup that
            // hit the cache would prove nothing).
            {
                let cache = session.cache().unwrap();
                assert!(
                    !cache.peers.contains_key(&1),
                    "the oldest peer must be evicted from the in-memory cache"
                );
            }
            // The evicted peer is gone from the in-memory cache, but a lookup
            // transparently re-resolves it from the indexed database read.
            let found = session.peer(user(1)).await.unwrap();
            assert!(matches!(found, Some(PeerInfo::User { id: 1, .. })));
        });
    }

    fn channel(id: i64) -> PeerId {
        PeerId::channel(id).unwrap()
    }

    // Mirrors grammers' own `exercise_sqlite_session` so both storages are
    // held to the same contract.
    #[test]
    fn behaves_like_the_upstream_storage() {
        block_on(async {
            let session = SqliteSession::load(store::open(":memory:").unwrap()).unwrap();

            assert_eq!(session.home_dc_id().unwrap(), DEFAULT_DC);
            session.set_home_dc_id(DEFAULT_DC + 1).await.unwrap();
            assert_eq!(session.home_dc_id().unwrap(), DEFAULT_DC + 1);

            let known = known_dc_options();
            assert_eq!(
                session.dc_option(known[0].id).unwrap(),
                Some(known[0].clone())
            );
            let new_dc_option = DcOption {
                id: 6,
                ipv4: SocketAddrV4::new(Ipv4Addr::from_bits(0), 1),
                ipv6: SocketAddrV6::new(Ipv6Addr::from_bits(0), 1, 0, 0),
                auth_key: Some([1; 256]),
            };
            assert_eq!(session.dc_option(new_dc_option.id).unwrap(), None);
            session.set_dc_option(&new_dc_option).await.unwrap();
            assert_eq!(
                session.dc_option(new_dc_option.id).unwrap(),
                Some(new_dc_option)
            );

            assert_eq!(session.peer(PeerId::self_user()).await.unwrap(), None);
            assert_eq!(session.peer(user(1)).await.unwrap(), None);
            let me = PeerInfo::User {
                id: 1,
                auth: None,
                bot: Some(true),
                is_self: Some(true),
            };
            session.cache_peer(me.clone()).await.unwrap();
            assert_eq!(
                session.peer(PeerId::self_user()).await.unwrap(),
                Some(me.clone())
            );
            assert_eq!(session.peer(user(1)).await.unwrap(), Some(me));

            assert_eq!(session.peer(channel(1)).await.unwrap(), None);
            let broadcast = PeerInfo::Channel {
                id: 1,
                auth: Some(PeerAuth::from_hash(-1)),
                kind: Some(ChannelKind::Broadcast),
            };
            session.cache_peer(broadcast.clone()).await.unwrap();
            assert_eq!(session.peer(channel(1)).await.unwrap(), Some(broadcast));

            let peers = vec![
                PeerInfo::Channel {
                    id: 2,
                    auth: Some(PeerAuth::from_hash(-2)),
                    kind: Some(ChannelKind::Megagroup),
                },
                PeerInfo::Channel {
                    id: 3,
                    auth: Some(PeerAuth::from_hash(-3)),
                    kind: None,
                },
            ];
            session.cache_peers(peers.clone()).await.unwrap();
            for peer in &peers {
                assert_eq!(session.peer(peer.id()).await.unwrap().as_ref(), Some(peer));
            }

            // A field going from `Some` to `None` keeps the old `Some`.
            session
                .cache_peers(vec![
                    PeerInfo::Channel {
                        id: 2,
                        auth: None,
                        kind: Some(ChannelKind::Broadcast),
                    },
                    PeerInfo::Channel {
                        id: 3,
                        auth: Some(PeerAuth::from_hash(-30)),
                        kind: None,
                    },
                ])
                .await
                .unwrap();
            assert_eq!(
                session.peer(channel(2)).await.unwrap(),
                Some(PeerInfo::Channel {
                    id: 2,
                    auth: Some(PeerAuth::from_hash(-2)),
                    kind: Some(ChannelKind::Broadcast),
                })
            );
            assert_eq!(
                session.peer(channel(3)).await.unwrap(),
                Some(PeerInfo::Channel {
                    id: 3,
                    auth: Some(PeerAuth::from_hash(-30)),
                    kind: None,
                })
            );

            assert_eq!(
                session.updates_state().await.unwrap(),
                UpdatesState::default()
            );
            session
                .set_update_state(UpdateState::All(UpdatesState {
                    pts: 1,
                    qts: 2,
                    date: 3,
                    seq: 4,
                    channels: vec![
                        ChannelState { id: 5, pts: 6 },
                        ChannelState { id: 7, pts: 8 },
                    ],
                }))
                .await
                .unwrap();
            session
                .set_update_state(UpdateState::Primary {
                    pts: 2,
                    date: 4,
                    seq: 5,
                })
                .await
                .unwrap();
            session
                .set_update_state(UpdateState::Secondary { qts: 3 })
                .await
                .unwrap();
            session
                .set_update_state(UpdateState::Channel { id: 7, pts: 9 })
                .await
                .unwrap();
            assert_eq!(
                session.updates_state().await.unwrap(),
                UpdatesState {
                    pts: 2,
                    qts: 3,
                    date: 4,
                    seq: 5,
                    channels: vec![
                        ChannelState { id: 5, pts: 6 },
                        ChannelState { id: 7, pts: 9 },
                    ],
                }
            );
        });
    }

    /// The peer cache serves merged entries, never caches unknown peers as
    /// None, resolves the self peer, and wipe clears it.
    #[test]
    fn peer_cache_is_merged_write_through_and_wipe_aware() {
        block_on(async {
            let session = SqliteSession::load(store::open(":memory:").unwrap()).unwrap();

            // Unknown peer: a miss, not a cached None — a later write resolves.
            assert_eq!(session.peer(user(1)).await.unwrap(), None);
            session
                .cache_peer(PeerInfo::User {
                    id: 1,
                    auth: None,
                    bot: None,
                    is_self: None,
                })
                .await
                .unwrap();
            let full = PeerInfo::User {
                id: 1,
                auth: Some(PeerAuth::from_hash(-42)),
                bot: Some(false),
                is_self: Some(false),
            };
            session.cache_peer(full.clone()).await.unwrap();
            // The cached entry is the merged one: the access hash survived.
            assert_eq!(session.peer(user(1)).await.unwrap(), Some(full));

            // The self peer resolves through the cache's self id.
            session
                .cache_peer(PeerInfo::User {
                    id: 5,
                    auth: None,
                    bot: Some(false),
                    is_self: Some(true),
                })
                .await
                .unwrap();
            assert!(session.peer(PeerId::self_user()).await.unwrap().is_some());

            // wipe empties the cache along with the tables.
            session.wipe().unwrap();
            assert_eq!(session.peer(user(1)).await.unwrap(), None);
            assert_eq!(session.peer(PeerId::self_user()).await.unwrap(), None);
        });
    }

    #[test]
    fn survives_reopen_and_wipe() {
        let path = std::env::temp_dir().join(format!(
            "project_alpha-session-test-{}.db",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&path);
        let dc_option = DcOption {
            id: 4,
            auth_key: Some([7; 256]),
            ..known_dc_options()[3].clone()
        };

        block_on(async {
            let session = SqliteSession::load(store::open(&path).unwrap()).unwrap();
            session.set_home_dc_id(4).await.unwrap();
            session.set_dc_option(&dc_option).await.unwrap();
        });

        let session = SqliteSession::load(store::open(&path).unwrap()).unwrap();
        assert_eq!(session.home_dc_id().unwrap(), 4);
        assert_eq!(session.dc_option(4).unwrap(), Some(dc_option));

        session.wipe().unwrap();
        assert_eq!(session.home_dc_id().unwrap(), DEFAULT_DC);
        assert_eq!(session.dc_option(4).unwrap().unwrap().auth_key, None);
        drop(session);

        let session = SqliteSession::load(store::open(&path).unwrap()).unwrap();
        assert_eq!(session.home_dc_id().unwrap(), DEFAULT_DC);
        drop(session);
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
        }
    }

    #[test]
    fn peer_read_cannot_overwrite_a_concurrent_store_with_stale_data() {
        use std::sync::{Arc, Barrier};
        use std::time::Duration;

        let old = PeerInfo::User {
            id: 1,
            auth: Some(PeerAuth::from_hash(11)),
            bot: None,
            is_self: None,
        };
        let new = PeerInfo::User {
            id: 1,
            auth: Some(PeerAuth::from_hash(22)),
            bot: None,
            is_self: None,
        };
        let db = store::open(":memory:").unwrap();
        write_peer(&db.lock().unwrap(), &old).unwrap();
        let mut session = SqliteSession::load(db).unwrap();
        let barrier = Arc::new((Barrier::new(2), Barrier::new(2)));
        session.peer_cache_barrier = Some(Arc::clone(&barrier));
        let session = Arc::new(session);

        let reader = {
            let session = Arc::clone(&session);
            std::thread::spawn(move || session.peer_cached(user(1)).unwrap())
        };
        barrier.0.wait();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let writer = {
            let session = Arc::clone(&session);
            let new = new.clone();
            std::thread::spawn(move || {
                session.store_peers(&[new]).unwrap();
                let _ = done_tx.send(());
            })
        };
        // With the old lock gap the writer commits while the reader is paused.
        // With the guard held it finishes after the release below instead.
        let _writer_finished_before_release = done_rx.recv_timeout(Duration::from_millis(250));
        barrier.1.wait();
        assert_eq!(reader.join().unwrap(), Some(old));
        writer.join().unwrap();
        assert_eq!(
            session.peer_cached(user(1)).unwrap(),
            Some(new),
            "the later committed peer must win the in-memory cache"
        );
    }

    #[test]
    fn dc_commit_failures_do_not_change_the_memory_cache() {
        let session = SqliteSession::load(store::open(":memory:").unwrap()).unwrap();
        session
            .conn()
            .unwrap()
            .execute_batch(
                "PRAGMA foreign_keys = ON;
             CREATE TABLE home_commit_guard (
                 orphan INTEGER REFERENCES dc_home(dc_id) DEFERRABLE INITIALLY DEFERRED
             );
             CREATE TRIGGER fail_home_commit AFTER INSERT ON dc_home
             WHEN NEW.dc_id = 3 BEGIN
                 INSERT INTO home_commit_guard VALUES (999);
             END;",
            )
            .unwrap();
        session.store_home_dc(3).unwrap_err();
        assert_eq!(session.home_dc_id().unwrap(), DEFAULT_DC);
        let rows: i64 = session
            .conn()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM dc_home", [], |row| row.get(0))
            .unwrap();
        assert_eq!(rows, 0, "the failed home-DC transaction rolls back");

        let session = SqliteSession::load(store::open(":memory:").unwrap()).unwrap();
        session
            .conn()
            .unwrap()
            .execute_batch(
                "PRAGMA foreign_keys = ON;
             CREATE TABLE option_commit_guard (
                 orphan INTEGER REFERENCES dc_option(dc_id) DEFERRABLE INITIALLY DEFERRED
             );
             CREATE TRIGGER fail_option_commit AFTER INSERT ON dc_option
             WHEN NEW.dc_id = 6 BEGIN
                 INSERT INTO option_commit_guard VALUES (999);
             END;",
            )
            .unwrap();
        let option = DcOption {
            id: 6,
            auth_key: Some([9; 256]),
            ..known_dc_options()[0].clone()
        };
        session.store_dc_option(&option).unwrap_err();
        assert_eq!(session.dc_option(6).unwrap(), None);
        let rows: i64 = session
            .conn()
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM dc_option WHERE dc_id = 6",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(rows, 0, "the failed DC-option transaction rolls back");
        assert!(!session.has_auth_key());
    }

    #[test]
    fn salt_persists_and_is_keyed_by_auth_key() {
        use grammers_client::sender::SaltStore;
        block_on(async {
            let session = SqliteSession::load(store::open(":memory:").unwrap()).unwrap();
            let key_a = [1u8; 256];
            let key_b = [2u8; 256];

            // Nothing persisted yet.
            assert_eq!(session.load(2, &key_a), None);

            // Persist after a successful exchange; load returns it verbatim.
            session.store(2, &key_a, 0x1122_3344_5566_7788, -7);
            assert_eq!(session.load(2, &key_a), Some((0x1122_3344_5566_7788, -7)));

            // A different auth_key must NOT inherit the salt (invalidation on
            // key change): the stored key is compared on load.
            assert_eq!(session.load(2, &key_b), None);

            // A new key for the same DC overwrites the row, dropping the old
            // key's salt for good.
            session.store(2, &key_b, 42, 3);
            assert_eq!(session.load(2, &key_b), Some((42, 3)));
            assert_eq!(session.load(2, &key_a), None);

            // DCs are independent.
            assert_eq!(session.load(4, &key_b), None);
            session.store(4, &key_b, 99, 0);
            assert_eq!(session.load(4, &key_b), Some((99, 0)));
            assert_eq!(session.load(2, &key_b), Some((42, 3)));
        });
    }

    /// Counts every `write_peer` (INSERT OR REPLACE fires AFTER INSERT) so a
    /// no-op `cache_peers` can be proven to issue zero writes.
    fn install_peer_write_counter(session: &SqliteSession) {
        session
            .conn()
            .unwrap()
            .execute_batch(
                "CREATE TABLE peer_write_log (n INTEGER);
             INSERT INTO peer_write_log VALUES (0);
             CREATE TRIGGER count_peer_writes AFTER INSERT ON peer_info
             BEGIN
                 UPDATE peer_write_log SET n = n + 1;
             END;",
            )
            .unwrap();
    }

    fn peer_write_count(session: &SqliteSession) -> i64 {
        session
            .conn()
            .unwrap()
            .query_row("SELECT n FROM peer_write_log", [], |row| row.get(0))
            .unwrap()
    }

    #[test]
    fn repeated_cache_peers_issues_no_database_writes() {
        block_on(async {
            let session = SqliteSession::load(store::open(":memory:").unwrap()).unwrap();
            install_peer_write_counter(&session);
            let peers = vec![
                PeerInfo::User {
                    id: 1,
                    auth: Some(PeerAuth::from_hash(10)),
                    bot: Some(false),
                    is_self: Some(false),
                },
                PeerInfo::Channel {
                    id: 2,
                    auth: Some(PeerAuth::from_hash(20)),
                    kind: Some(ChannelKind::Megagroup),
                },
            ];
            session.cache_peers(peers.clone()).await.unwrap();
            assert_eq!(
                peer_write_count(&session),
                2,
                "first store writes both peers"
            );

            // Identical peers: phase 1 finds them clean and returns before any
            // conn lock or transaction.
            session.cache_peers(peers.clone()).await.unwrap();
            assert_eq!(
                peer_write_count(&session),
                2,
                "repeated store writes nothing"
            );

            // A partial update carrying no new persistent field is also clean.
            session
                .cache_peers(vec![
                    PeerInfo::User {
                        id: 1,
                        auth: None,
                        bot: None,
                        is_self: None,
                    },
                    PeerInfo::Channel {
                        id: 2,
                        auth: None,
                        kind: None,
                    },
                ])
                .await
                .unwrap();
            assert_eq!(
                peer_write_count(&session),
                2,
                "no-op partial merge writes nothing"
            );
            // The known access hashes survived in the cache.
            assert_eq!(
                session.peer(user(1)).await.unwrap().unwrap().auth(),
                Some(PeerAuth::from_hash(10))
            );
        });
    }

    #[test]
    fn partial_merge_with_a_new_auth_hash_is_written() {
        block_on(async {
            let session = SqliteSession::load(store::open(":memory:").unwrap()).unwrap();
            install_peer_write_counter(&session);
            session
                .cache_peer(PeerInfo::User {
                    id: 1,
                    auth: Some(PeerAuth::from_hash(10)),
                    bot: None,
                    is_self: None,
                })
                .await
                .unwrap();
            assert_eq!(peer_write_count(&session), 1);

            // Same peer, new access hash: must be written, not skipped.
            session
                .cache_peer(PeerInfo::User {
                    id: 1,
                    auth: Some(PeerAuth::from_hash(99)),
                    bot: None,
                    is_self: None,
                })
                .await
                .unwrap();
            assert_eq!(
                peer_write_count(&session),
                2,
                "a changed hash forces a write"
            );
            assert_eq!(
                session.peer(user(1)).await.unwrap(),
                Some(PeerInfo::User {
                    id: 1,
                    auth: Some(PeerAuth::from_hash(99)),
                    bot: None,
                    is_self: None,
                })
            );
        });
    }

    #[test]
    fn self_id_is_refreshed_even_when_the_write_is_skipped() {
        block_on(async {
            let session = SqliteSession::load(store::open(":memory:").unwrap()).unwrap();
            let me = PeerInfo::User {
                id: 7,
                auth: Some(PeerAuth::from_hash(70)),
                bot: Some(false),
                is_self: Some(true),
            };
            session.cache_peer(me.clone()).await.unwrap();
            assert_eq!(session.cache().unwrap().self_id, Some(7));

            // Force the stale state the guard defends against: the self peer is
            // cached and its row is unchanged, but self_id was lost.
            session.cache().unwrap().self_id = None;
            install_peer_write_counter(&session);
            session.cache_peer(me.clone()).await.unwrap();
            assert_eq!(
                session.cache().unwrap().self_id,
                Some(7),
                "self_id is restored"
            );
            assert_eq!(
                peer_write_count(&session),
                0,
                "the unchanged row is not rewritten"
            );
            assert_eq!(session.peer(PeerId::self_user()).await.unwrap(), Some(me));
        });
    }

    #[test]
    fn concurrent_stores_keep_the_cache_consistent_with_the_database() {
        use std::sync::Arc;
        let session = Arc::new(SqliteSession::load(store::open(":memory:").unwrap()).unwrap());
        // Seed a known value so a stale cache overwrite would be detectable.
        session
            .store_peers(&[PeerInfo::User {
                id: 1,
                auth: Some(PeerAuth::from_hash(5)),
                bot: None,
                is_self: None,
            }])
            .unwrap();

        let mut handles = Vec::new();
        for hash in [11i64, 22, 33, 44] {
            let session = Arc::clone(&session);
            handles.push(std::thread::spawn(move || {
                session
                    .store_peers(&[PeerInfo::User {
                        id: 1,
                        auth: Some(PeerAuth::from_hash(hash)),
                        bot: None,
                        is_self: None,
                    }])
                    .unwrap();
            }));
        }
        for handle in handles {
            handle.join().unwrap();
        }

        // The conn guard is held through the cache update, so the last writer
        // to commit is also the last to fill the cache: memory must match the
        // DB exactly (no stale overwrite, no deadlock).
        let db_auth = read_peer(&session.conn().unwrap(), user(1))
            .unwrap()
            .unwrap()
            .auth();
        // Read the in-memory cache DIRECTLY: peer_cached falls through to the
        // DB on a miss, which would mask a stale or empty cache.
        let cache_auth = session
            .cache()
            .unwrap()
            .peers
            .get(&1)
            .cloned()
            .expect("the concurrent stores filled the peer cache")
            .auth();
        assert_eq!(
            cache_auth, db_auth,
            "cache must not diverge from the committed row"
        );
        assert_ne!(
            cache_auth,
            Some(PeerAuth::from_hash(5)),
            "a concurrent store won"
        );
    }

    /// Intra-batch duplicates fold per id BEFORE the dirty filter, with
    /// last-Some-wins exactly like the sequential phase-2 merge.
    #[test]
    fn intra_batch_duplicates_fold_before_the_dirty_filter() {
        block_on(async {
            let session = SqliteSession::load(store::open(":memory:").unwrap()).unwrap();
            let seeded = PeerInfo::User {
                id: 1,
                auth: Some(PeerAuth::from_hash(5)),
                bot: None,
                is_self: None,
            };
            session.cache_peer(seeded.clone()).await.unwrap();
            install_peer_write_counter(&session);

            // The last copy restores the known hash: the folded batch is clean,
            // so nothing is written and the cache keeps the seeded value.
            session
                .cache_peers(vec![
                    PeerInfo::User {
                        id: 1,
                        auth: Some(PeerAuth::from_hash(11)),
                        bot: None,
                        is_self: None,
                    },
                    seeded,
                ])
                .await
                .unwrap();
            assert_eq!(peer_write_count(&session), 0, "the folded batch is a no-op");
            assert_eq!(
                session
                    .cache()
                    .unwrap()
                    .peers
                    .get(&1)
                    .cloned()
                    .unwrap()
                    .auth(),
                Some(PeerAuth::from_hash(5)),
                "the last copy wins inside the batch"
            );

            // Complementary copies write ONCE with every field merged.
            session
                .cache_peers(vec![
                    PeerInfo::User {
                        id: 1,
                        auth: None,
                        bot: Some(true),
                        is_self: None,
                    },
                    PeerInfo::User {
                        id: 1,
                        auth: Some(PeerAuth::from_hash(21)),
                        bot: None,
                        is_self: None,
                    },
                ])
                .await
                .unwrap();
            assert_eq!(
                peer_write_count(&session),
                1,
                "one folded write, not one per copy"
            );
            assert_eq!(
                session.peer(user(1)).await.unwrap(),
                Some(PeerInfo::User {
                    id: 1,
                    auth: Some(PeerAuth::from_hash(21)),
                    bot: Some(true),
                    is_self: None,
                })
            );
        });
    }

    #[test]
    fn salt_survives_reopen_and_wipe_clears_it() {
        use grammers_client::sender::SaltStore;
        let path =
            std::env::temp_dir().join(format!("project_alpha-salt-test-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let key = [7u8; 256];

        block_on(async {
            let session = SqliteSession::load(store::open(&path).unwrap()).unwrap();
            session.store(2, &key, 0xdead_beef, 12);
        });

        // A fresh session over the same file reuses the persisted salt.
        let session = SqliteSession::load(store::open(&path).unwrap()).unwrap();
        assert_eq!(session.load(2, &key), Some((0xdead_beef, 12)));

        // wipe (logout) erases the salt along with the auth tables.
        session.wipe().unwrap();
        assert_eq!(session.load(2, &key), None);
        drop(session);

        let session = SqliteSession::load(store::open(&path).unwrap()).unwrap();
        assert_eq!(session.load(2, &key), None);
        drop(session);
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
        }
    }

    /// The shared-transaction helper must persist EXACTLY what the
    /// owning-transaction `store_update_state` persists, for every variant.
    #[test]
    fn write_update_state_in_tx_matches_store_update_state() {
        use grammers_session::types::{ChannelState, UpdatesState};
        let sequence = || {
            vec![
                UpdateState::All(UpdatesState {
                    pts: 1,
                    qts: 2,
                    date: 3,
                    seq: 4,
                    channels: vec![
                        ChannelState { id: 5, pts: 6 },
                        ChannelState { id: 7, pts: 8 },
                    ],
                }),
                UpdateState::Primary {
                    pts: 2,
                    date: 4,
                    seq: 5,
                },
                UpdateState::Secondary { qts: 3 },
                UpdateState::Channel { id: 7, pts: 9 },
            ]
        };
        // Reference: each write owns its own transaction.
        let ref_session = SqliteSession::load(store::open(":memory:").unwrap()).unwrap();
        for state in sequence() {
            ref_session.store_update_state(state).unwrap();
        }
        // Shared path: every write rides ONE transaction.
        let db = store::open(":memory:").unwrap();
        {
            let mut conn = db.lock().unwrap();
            let tx = conn.transaction().unwrap();
            for state in sequence() {
                write_update_state_in_tx(&tx, &state).unwrap();
            }
            tx.commit().unwrap();
        }
        let session = SqliteSession::load(db).unwrap();
        block_on(async {
            assert_eq!(
                session.updates_state().await.unwrap(),
                ref_session.updates_state().await.unwrap()
            );
        });
    }

    /// Per-variant parity on a FRESH database each time. `Primary`/`Secondary`
    /// hit the `UPDATE ... ; updated == 0` INSERT fallback because an empty
    /// `update_state` has no row; `All` and `Channel` must match as well.
    #[test]
    fn write_update_state_in_tx_matches_store_update_state_per_variant() {
        use grammers_session::types::{ChannelState, UpdatesState};
        let variants: Vec<fn() -> UpdateState> = vec![
            || {
                UpdateState::All(UpdatesState {
                    pts: 1,
                    qts: 2,
                    date: 3,
                    seq: 4,
                    channels: vec![ChannelState { id: 5, pts: 6 }],
                })
            },
            || UpdateState::Primary {
                pts: 7,
                date: 8,
                seq: 9,
            },
            || UpdateState::Secondary { qts: 10 },
            || UpdateState::Channel { id: 11, pts: 12 },
        ];
        for (index, make) in variants.into_iter().enumerate() {
            let ref_session = SqliteSession::load(store::open(":memory:").unwrap()).unwrap();
            ref_session.store_update_state(make()).unwrap();

            let db = store::open(":memory:").unwrap();
            {
                let mut conn = db.lock().unwrap();
                let tx = conn.transaction().unwrap();
                write_update_state_in_tx(&tx, &make()).unwrap();
                tx.commit().unwrap();
            }
            let session = SqliteSession::load(db).unwrap();
            let reference = block_on(async { ref_session.updates_state().await.unwrap() });
            let shared = block_on(async { session.updates_state().await.unwrap() });
            assert_eq!(
                shared, reference,
                "variant {index} must persist identically"
            );
        }

        // Explicit INSERT-fallback check: Secondary over an EMPTY update_state
        // reports updated == 0 and inserts the all-zero row carrying its qts.
        let db = store::open(":memory:").unwrap();
        {
            let mut conn = db.lock().unwrap();
            let tx = conn.transaction().unwrap();
            write_update_state_in_tx(&tx, &UpdateState::Secondary { qts: 42 }).unwrap();
            tx.commit().unwrap();
        }
        let session = SqliteSession::load(db).unwrap();
        assert_eq!(
            block_on(async { session.updates_state().await.unwrap() }),
            UpdatesState {
                pts: 0,
                qts: 42,
                date: 0,
                seq: 0,
                channels: Vec::new()
            }
        );
    }

    #[test]
    fn salt_store_skips_when_db_locked_and_roundtrips_when_unlocked() {
        use grammers_client::sender::SaltStore;

        let db = store::open(":memory:").unwrap();
        let session = SqliteSession::load(db.clone()).unwrap();
        let auth_key = [0xAB_u8; 256];

        // (a) While another guard holds the DB mutex, store() returns immediately
        // without blocking or deadlocking.
        {
            let _guard = db.lock().unwrap();
            session.store(2, &auth_key, 123_456_789, -5);
        }
        assert_eq!(session.load(2, &auth_key), None);

        // (b) When unlocked, store() persists and load() reads it back.
        session.store(2, &auth_key, 123_456_789, -5);
        assert_eq!(session.load(2, &auth_key), Some((123_456_789, -5)));
        // A different auth_key for the same DC does not inherit the old salt.
        assert_eq!(session.load(2, &[0xCD_u8; 256]), None);
    }
}
