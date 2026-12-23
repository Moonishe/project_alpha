//! Search-only cursor ownership and transactional page buffering.
//! Kept independent of Telegram so pagination failure/race cases run without accounts.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;
use std::time::{Duration, Instant};

pub(super) const CURSOR_CAPACITY: usize = 256;
pub(super) const CURSOR_TTL: Duration = Duration::from_secs(10 * 60);
pub(super) const PAGE_SCAN_BUDGET: usize = 500;
pub(super) const PAGE_TIME_BUDGET: Duration = Duration::from_secs(10);

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct SearchOwner {
    pub slot: String,
    pub generation: u64,
    pub peer_id: Option<i64>,
    pub query: String,
    pub filter: String,
}

struct Entry<T> {
    owner: SearchOwner,
    cursor: Arc<T>,
    last_used: Instant,
    order: u64,
}

/// Only idle cursors may be evicted. A request's Arc is its lease: a cursor
/// that was checked out before a slow await cannot disappear under capacity
/// pressure. Explicit cancellation/lifecycle invalidation still revokes it.
pub(super) struct CursorRegistry<T> {
    entries: HashMap<String, Entry<T>>,
    sequence: u64,
    capacity: usize,
    ttl: Duration,
}

impl<T> CursorRegistry<T> {
    pub fn new(capacity: usize, ttl: Duration) -> Self {
        Self { entries: HashMap::new(), sequence: 0, capacity, ttl }
    }

    pub fn expire_idle(&mut self, now: Instant) {
        self.entries.retain(|_, entry| {
            Arc::strong_count(&entry.cursor) > 1
                || now.saturating_duration_since(entry.last_used) < self.ttl
        });
    }

    fn next_token(&mut self) -> String {
        self.sequence = self.sequence.checked_add(1).expect("search cursor sequence exhausted");
        format!("s{:x}", self.sequence)
    }

    pub fn insert(&mut self, owner: SearchOwner, state: T, now: Instant) -> Option<(String, Arc<T>)> {
        self.expire_idle(now);
        if self.entries.len() >= self.capacity {
            let oldest = self.entries.iter()
                .filter(|(_, entry)| Arc::strong_count(&entry.cursor) == 1)
                .min_by_key(|(_, entry)| (entry.last_used, entry.order))
                .map(|(token, _)| token.clone());
            self.entries.remove(&oldest?);
        }
        let token = self.next_token();
        let cursor = Arc::new(state);
        self.entries.insert(token.clone(), Entry {
            owner, cursor: Arc::clone(&cursor), last_used: now, order: self.sequence,
        });
        Some((token, cursor))
    }

    pub fn lookup(&mut self, token: &str, owner: &SearchOwner, now: Instant) -> Option<Arc<T>> {
        if !valid_token(token) {
            return None;
        }
        self.expire_idle(now);
        let entry = self.entries.get_mut(token)?;
        // A foreign/mistyped context must neither revoke nor refresh its owner's cursor.
        if entry.owner != *owner {
            return None;
        }
        entry.last_used = now;
        Some(Arc::clone(&entry.cursor))
    }

    pub fn contains(&self, token: &str, cursor: &Arc<T>) -> bool {
        self.entries.get(token).is_some_and(|entry| Arc::ptr_eq(&entry.cursor, cursor))
    }

    pub fn remove(&mut self, token: &str, cursor: &Arc<T>) {
        if self.contains(token, cursor) {
            self.entries.remove(token);
        }
    }

    pub fn release(&mut self, token: &str, owner: &SearchOwner) {
        if self.entries.get(token).is_some_and(|entry| &entry.owner == owner) {
            self.entries.remove(token);
        }
    }

    pub fn cancel(&mut self, token: &str, slot: &str, generation: u64) -> bool {
        let owned = self.entries.get(token).is_some_and(|entry| {
            entry.owner.slot == slot && entry.owner.generation == generation
        });
        if owned {
            self.entries.remove(token);
        }
        owned
    }

    pub fn forget_slot(&mut self, slot: &str) {
        self.entries.retain(|_, entry| entry.owner.slot != slot);
    }

    pub fn forget_old_generations(&mut self, slot: &str, generation: u64) {
        self.entries.retain(|_, entry| {
            entry.owner.slot != slot || entry.owner.generation >= generation
        });
    }

    /// Successful continuation consumes its input token. Two callers that
    /// checked out the same token before waiting cannot advance two pages.
    pub fn rotate(&mut self, token: &str, cursor: &Arc<T>, now: Instant) -> Option<String> {
        if !self.contains(token, cursor) {
            return None;
        }
        let mut entry = self.entries.remove(token)?;
        let next = self.next_token();
        entry.last_used = now;
        entry.order = self.sequence;
        self.entries.insert(next.clone(), entry);
        Some(next)
    }
}

fn valid_token(token: &str) -> bool {
    (2..=32).contains(&token.len())
        && token.starts_with('s')
        && token[1..].chars().all(|c| c.is_ascii_hexdigit())
}

pub(super) enum SearchScan<T> {
    Match((i64, i32), T),
    Filtered,
}

pub(super) trait SearchSource {
    type Row;
    type Error;
    async fn next(&mut self) -> Result<Option<SearchScan<Self::Row>>, Self::Error>;
}

/// Results consumed from the Telegram iterator belong to this cursor until a
/// successful page commit. An error (or a dropped IPC future) never discards
/// seven already collected hits or advances their seen-set without the rows.
pub(super) struct PageBuffer<T> {
    pending: VecDeque<T>,
    seen: HashSet<(i64, i32)>,
    exhausted: bool,
}

impl<T> Default for PageBuffer<T> {
    fn default() -> Self {
        Self { pending: VecDeque::new(), seen: HashSet::new(), exhausted: false }
    }
}

impl<T> PageBuffer<T> {
    pub fn commit(&mut self, limit: usize) -> (Vec<T>, bool) {
        let count = limit.min(self.pending.len());
        let rows = self.pending.drain(..count).collect();
        (rows, !self.exhausted || !self.pending.is_empty())
    }
}

/// One extra visible hit distinguishes a full last page from a continuation.
/// Filtered and duplicate hits count towards the budget too; reaching it may
/// legitimately yield an empty page with a fresh continuation token.
pub(super) async fn fill_page<S: SearchSource>(
    source: &mut S,
    page: &mut PageBuffer<S::Row>,
    limit: usize,
    budget: usize,
    time_budget: Duration,
    current: impl Fn() -> Result<(), S::Error>,
) -> Result<(), S::Error> {
    current()?;
    let started = Instant::now();
    let mut scanned = 0;
    while !page.exhausted && page.pending.len() <= limit && scanned < budget {
        if scanned > 0 && started.elapsed() >= time_budget {
            break;
        }
        let next = source.next().await;
        // This also runs for errors and EOF: a late network response may not
        // publish an empty success or the wrong error for a retired account.
        current()?;
        match next? {
            Some(SearchScan::Match(identity, row)) => {
                if page.seen.insert(identity) {
                    page.pending.push_back(row);
                }
            }
            Some(SearchScan::Filtered) => {}
            None => page.exhausted = true,
        }
        scanned += 1;
    }
    current()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::future::Future;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::task::{Context, Poll, Wake, Waker};

    fn run<T>(future: impl Future<Output = T>) -> T {
        struct Noop;
        impl Wake for Noop { fn wake(self: Arc<Self>) {} }
        let waker = Waker::from(Arc::new(Noop));
        let mut cx = Context::from_waker(&waker);
        let mut future = std::pin::pin!(future);
        loop {
            match future.as_mut().poll(&mut cx) {
                Poll::Ready(result) => return result,
                Poll::Pending => std::thread::yield_now(),
            }
        }
    }

    fn owner(slot: &str, generation: u64, peer_id: Option<i64>) -> SearchOwner {
        SearchOwner { slot: slot.into(), generation, peer_id, query: "test".into(), filter: "all".into() }
    }

    struct MockSource {
        rows: VecDeque<Result<SearchScan<(i64, i32)>, &'static str>>,
        calls: usize,
    }

    impl MockSource {
        fn hits(peer: i64, count: i32) -> Self {
            Self {
                rows: (1..=count).map(|id| Ok(SearchScan::Match((peer, id), (peer, id)))).collect(),
                calls: 0,
            }
        }
    }

    impl SearchSource for MockSource {
        type Row = (i64, i32);
        type Error = &'static str;
        async fn next(&mut self) -> Result<Option<SearchScan<Self::Row>>, Self::Error> {
            self.calls += 1;
            self.rows.pop_front().transpose()
        }
    }

    #[test]
    fn search_pages_cross_fifty_and_thirty_without_losing_lookahead() {
        for (limit, count) in [(50, 51), (30, 31)] {
            let mut source = MockSource::hits(10, count);
            let mut page = PageBuffer::default();
            run(fill_page(&mut source, &mut page, limit, PAGE_SCAN_BUDGET, PAGE_TIME_BUDGET, || Ok(()))).unwrap();
            let (first, more) = page.commit(limit);
            assert!(more);
            assert_eq!(first.len(), limit);
            run(fill_page(&mut source, &mut page, limit, PAGE_SCAN_BUDGET, PAGE_TIME_BUDGET, || Ok(()))).unwrap();
            let (last, more) = page.commit(limit);
            assert!(!more);
            assert_eq!(last, [(10, count)]);
        }
    }

    #[test]
    fn search_exact_full_last_page_has_no_phantom_continuation() {
        for limit in [30, 50] {
            let mut source = MockSource::hits(10, limit);
            let mut page = PageBuffer::default();
            run(fill_page(&mut source, &mut page, limit as usize, PAGE_SCAN_BUDGET, PAGE_TIME_BUDGET, || Ok(()))).unwrap();
            let (rows, more) = page.commit(limit as usize);
            assert_eq!(rows.len(), limit as usize);
            assert!(!more);
        }
    }

    #[test]
    fn search_zero_one_and_below_page_limits_finish() {
        for (limit, count) in [(50, 0), (50, 1), (50, 49), (30, 0), (30, 1), (30, 29)] {
            let mut source = MockSource::hits(10, count);
            let mut page = PageBuffer::default();
            run(fill_page(&mut source, &mut page, limit, PAGE_SCAN_BUDGET, PAGE_TIME_BUDGET, || Ok(()))).unwrap();
            let (rows, more) = page.commit(limit);
            assert_eq!(rows.len(), count as usize);
            assert!(!more);
        }
    }

    #[test]
    fn search_failure_after_seven_hits_retries_entire_uncommitted_page() {
        let mut source = MockSource::hits(10, 31);
        source.rows.insert(7, Err("network"));
        let mut page = PageBuffer::default();
        assert_eq!(run(fill_page(&mut source, &mut page, 30, PAGE_SCAN_BUDGET, PAGE_TIME_BUDGET, || Ok(()))), Err("network"));
        // Seven rows and their dedup identities are still staged on the cursor.
        assert_eq!(page.pending.len(), 7);
        run(fill_page(&mut source, &mut page, 30, PAGE_SCAN_BUDGET, PAGE_TIME_BUDGET, || Ok(()))).unwrap();
        let (first, more) = page.commit(30);
        assert!(more);
        assert_eq!(first, (1..=30).map(|id| (10, id)).collect::<Vec<_>>());
        run(fill_page(&mut source, &mut page, 30, PAGE_SCAN_BUDGET, PAGE_TIME_BUDGET, || Ok(()))).unwrap();
        assert_eq!(page.commit(30), (vec![(10, 31)], false));
    }

    #[test]
    fn search_dedup_keeps_same_message_id_in_different_peers_and_new_incoming() {
        let mut source = MockSource::hits(10, 3);
        source.rows.extend([
            Ok(SearchScan::Match((10, 3), (10, 3))),
            Ok(SearchScan::Match((20, 3), (20, 3))),
            Ok(SearchScan::Match((10, 4), (10, 4))),
        ]);
        let mut page = PageBuffer::default();
        run(fill_page(&mut source, &mut page, 3, PAGE_SCAN_BUDGET, PAGE_TIME_BUDGET, || Ok(()))).unwrap();
        assert_eq!(page.commit(3), (vec![(10, 1), (10, 2), (10, 3)], true));
        run(fill_page(&mut source, &mut page, 3, PAGE_SCAN_BUDGET, PAGE_TIME_BUDGET, || Ok(()))).unwrap();
        assert_eq!(page.commit(3), (vec![(20, 3), (10, 4)], false));
    }

    #[test]
    fn search_filtered_and_duplicate_rows_obey_scan_budget_and_continue() {
        let mut source = MockSource::hits(10, 1);
        source.rows.extend((0..PAGE_SCAN_BUDGET).map(|_| Ok(SearchScan::Filtered)));
        source.rows.push_back(Ok(SearchScan::Match((20, 2), (20, 2))));
        let mut page = PageBuffer::default();
        run(fill_page(&mut source, &mut page, 1, PAGE_SCAN_BUDGET, PAGE_TIME_BUDGET, || Ok(()))).unwrap();
        assert_eq!(source.calls, PAGE_SCAN_BUDGET);
        assert_eq!(page.commit(1), (vec![(10, 1)], true));
        run(fill_page(&mut source, &mut page, 1, 1, PAGE_TIME_BUDGET, || Ok(()))).unwrap();
        assert_eq!(page.commit(1), (vec![], true));
        run(fill_page(&mut source, &mut page, 1, PAGE_SCAN_BUDGET, PAGE_TIME_BUDGET, || Ok(()))).unwrap();
        assert_eq!(page.commit(1), (vec![(20, 2)], false));

        let mut source = MockSource::hits(10, 1);
        source.rows.extend((0..1000).map(|_| Ok(SearchScan::Match((10, 1), (10, 1)))));
        let mut page = PageBuffer::default();
        run(fill_page(&mut source, &mut page, 30, PAGE_SCAN_BUDGET, PAGE_TIME_BUDGET, || Ok(()))).unwrap();
        assert_eq!(source.calls, PAGE_SCAN_BUDGET);
        assert_eq!(page.commit(30), (vec![(10, 1)], true));
    }

    struct RetiringSource<'a> { current: &'a AtomicBool, eof: bool }
    impl SearchSource for RetiringSource<'_> {
        type Row = (i64, i32);
        type Error = &'static str;
        async fn next(&mut self) -> Result<Option<SearchScan<Self::Row>>, Self::Error> {
            let mut yielded = false;
            std::future::poll_fn(|cx| {
                if yielded { return Poll::Ready(()); }
                yielded = true;
                self.current.store(false, Ordering::SeqCst);
                cx.waker().wake_by_ref();
                Poll::Pending
            }).await;
            Ok((!self.eof).then_some(SearchScan::Match((10, 1), (10, 1))))
        }
    }

    #[test]
    fn search_generation_is_rechecked_after_pending_network_and_eof() {
        for eof in [false, true] {
            let current = AtomicBool::new(true);
            let mut source = RetiringSource { current: &current, eof };
            let mut page = PageBuffer::default();
            let result = run(fill_page(&mut source, &mut page, 30, PAGE_SCAN_BUDGET, PAGE_TIME_BUDGET, || {
                if current.load(Ordering::SeqCst) { Ok(()) } else { Err("account gone") }
            }));
            assert_eq!(result, Err("account gone"));
            assert!(page.pending.is_empty());
            assert!(!page.exhausted);
        }
    }

    #[test]
    fn search_rechecks_before_fetch_and_final_commit() {
        let mut source = MockSource::hits(10, 0);
        let mut page = PageBuffer::default();
        assert_eq!(run(fill_page(&mut source, &mut page, 30, PAGE_SCAN_BUDGET, PAGE_TIME_BUDGET, || Err("gone"))), Err("gone"));
        assert_eq!(source.calls, 0);
        let checks = Cell::new(0);
        assert_eq!(run(fill_page(&mut source, &mut page, 30, PAGE_SCAN_BUDGET, PAGE_TIME_BUDGET, || {
            checks.set(checks.get() + 1);
            if checks.get() < 3 { Ok(()) } else { Err("gone before commit") }
        })), Err("gone before commit"));
    }

    #[test]
    fn search_registry_257th_evicts_oldest_idle_and_preserves_active_arc() {
        let now = Instant::now();
        let mut registry = CursorRegistry::new(CURSOR_CAPACITY, CURSOR_TTL);
        let a = owner("a", 1, Some(10));
        let (active_token, active) = registry.insert(a.clone(), 0, now).unwrap();
        let mut idle_tokens = Vec::new();
        for id in 1..256 {
            let (token, cursor) = registry.insert(a.clone(), id, now).unwrap();
            idle_tokens.push(token);
            drop(cursor);
        }
        let (last, lease) = registry.insert(a.clone(), 256, now).unwrap();
        assert!(registry.contains(&active_token, &active));
        assert!(registry.contains(&last, &lease));
        assert!(registry.lookup(&idle_tokens[0], &a, now).is_none());
        assert!(registry.lookup(&idle_tokens[1], &a, now).is_some());
        assert_eq!(registry.entries.len(), CURSOR_CAPACITY);
    }

    #[test]
    fn search_registry_full_of_active_leases_returns_capacity_without_eviction() {
        let now = Instant::now();
        let mut registry = CursorRegistry::new(2, CURSOR_TTL);
        let a = owner("a", 1, None);
        let (first, first_arc) = registry.insert(a.clone(), 1, now).unwrap();
        let (second, second_arc) = registry.insert(a.clone(), 2, now).unwrap();
        assert!(registry.insert(a, 3, now).is_none());
        assert!(registry.contains(&first, &first_arc));
        assert!(registry.contains(&second, &second_arc));
    }

    #[test]
    fn search_wrong_slot_query_peer_kind_generation_and_filter_cannot_revoke_owner() {
        let now = Instant::now();
        let a = owner("a", 1, Some(10));
        let mut registry = CursorRegistry::new(2, CURSOR_TTL);
        let (token, cursor) = registry.insert(a.clone(), (), now).unwrap();
        let mut wrong_query = a.clone(); wrong_query.query = "other".into();
        let mut wrong_filter = a.clone(); wrong_filter.filter = "photos".into();
        for foreign in [owner("b", 1, Some(10)), owner("a", 2, Some(10)), owner("a", 1, Some(20)), owner("a", 1, None), wrong_query, wrong_filter] {
            assert!(registry.lookup(&token, &foreign, now).is_none());
            assert!(registry.contains(&token, &cursor));
        }
        assert!(!registry.cancel(&token, "b", 1));
        assert!(!registry.cancel(&token, "a", 2));
        assert!(registry.lookup(&token, &a, now).is_some());
        for malformed in ["", "s", "sxyz", "s/1", "s١"] {
            assert!(registry.lookup(malformed, &a, now).is_none());
        }
    }

    #[test]
    fn search_ttl_expires_idle_only_and_valid_lookup_refreshes_idle_deadline() {
        let now = Instant::now();
        let mut registry = CursorRegistry::new(3, CURSOR_TTL);
        let a = owner("a", 1, None);
        let (idle, idle_arc) = registry.insert(a.clone(), 1, now).unwrap();
        drop(idle_arc);
        let (active, active_arc) = registry.insert(a.clone(), 2, now).unwrap();
        let (refreshed, refreshed_arc) = registry.insert(a.clone(), 3, now).unwrap();
        drop(refreshed_arc);
        drop(registry.lookup(&refreshed, &a, now + CURSOR_TTL / 2).unwrap());
        registry.expire_idle(now + CURSOR_TTL);
        assert!(registry.lookup(&idle, &a, now + CURSOR_TTL).is_none());
        assert!(registry.contains(&active, &active_arc));
        assert!(registry.lookup(&refreshed, &a, now + CURSOR_TTL).is_some());
        drop(active_arc);
        registry.expire_idle(now + CURSOR_TTL);
        assert!(registry.lookup(&active, &a, now + CURSOR_TTL).is_none());
    }

    #[test]
    fn search_consumed_token_rejects_a_waiting_parallel_continuation() {
        let now = Instant::now();
        let mut registry = CursorRegistry::new(2, CURSOR_TTL);
        let a = owner("a", 1, None);
        let (token, first) = registry.insert(a.clone(), (), now).unwrap();
        let waiting = registry.lookup(&token, &a, now).unwrap();
        let next = registry.rotate(&token, &first, now).unwrap();
        assert_ne!(next, token);
        assert!(!registry.contains(&token, &waiting));
        assert!(registry.rotate(&token, &waiting, now).is_none());
        assert!(registry.contains(&next, &first));
    }

    #[test]
    fn search_cancel_and_slot_retirement_invalidate_inflight_without_affecting_b() {
        let now = Instant::now();
        let mut registry = CursorRegistry::new(4, CURSOR_TTL);
        let a = owner("a", 1, None);
        let b = owner("b", 1, None);
        let (cancelled, cancelled_arc) = registry.insert(a.clone(), 1, now).unwrap();
        let (retired, retired_arc) = registry.insert(a.clone(), 2, now).unwrap();
        let (other, other_arc) = registry.insert(b.clone(), 3, now).unwrap();
        assert!(registry.cancel(&cancelled, "a", 1));
        assert!(!registry.contains(&cancelled, &cancelled_arc));
        registry.forget_old_generations("a", 2);
        assert!(!registry.contains(&retired, &retired_arc));
        let (new_a, new_arc) = registry.insert(owner("a", 2, None), 4, now).unwrap();
        assert!(registry.lookup(&new_a, &a, now).is_none());
        // A request that obtained its handles before logout can resume late.
        registry.forget_old_generations("a", 1);
        assert!(registry.contains(&new_a, &new_arc));
        registry.release(&new_a, &a);
        let mut wrong_query = owner("a", 2, None);
        wrong_query.query.push('x');
        registry.release(&new_a, &wrong_query);
        assert!(registry.contains(&new_a, &new_arc));
        registry.release(&new_a, &owner("a", 2, None));
        assert!(!registry.contains(&new_a, &new_arc));
        let (new_a, new_arc) = registry.insert(owner("a", 2, None), 5, now).unwrap();
        registry.forget_slot("a");
        assert!(!registry.contains(&new_a, &new_arc));
        assert!(registry.contains(&other, &other_arc));
        registry.remove(&other, &other_arc);
        assert!(!registry.contains(&other, &other_arc));
    }

    #[test]
    fn search_time_budget_stops_filtered_scan_and_continues() {
        let mut source = MockSource {
            rows: vec![
                Ok(SearchScan::Filtered),
                Ok(SearchScan::Filtered),
                Ok(SearchScan::Match((42, 7), (42, 7))),
            ].into(),
            calls: 0,
        };
        let mut page = PageBuffer::default();
        // Zero time budget still advances one item per call so continuation makes progress.
        run(fill_page(&mut source, &mut page, 30, PAGE_SCAN_BUDGET, Duration::ZERO, || Ok(()))).unwrap();
        assert_eq!(source.calls, 1);
        assert_eq!(page.commit(30), (vec![], true));

        run(fill_page(&mut source, &mut page, 30, PAGE_SCAN_BUDGET, Duration::ZERO, || Ok(()))).unwrap();
        assert_eq!(source.calls, 2);
        assert_eq!(page.commit(30), (vec![], true));

        run(fill_page(&mut source, &mut page, 30, PAGE_SCAN_BUDGET, PAGE_TIME_BUDGET, || Ok(()))).unwrap();
        // Call 3 yields the match; call 4 observes EOF so the last page ends cleanly.
        assert_eq!(source.calls, 4);
        assert_eq!(page.commit(30), (vec![(42, 7)], false));
    }

    #[test]
    fn search_registry_257_distinct_owners_keep_isolation_and_active_leases() {
        let now = Instant::now();
        let mut registry = CursorRegistry::new(CURSOR_CAPACITY, CURSOR_TTL);
        let first_owner = owner("slot-0", 1, Some(100));
        let (active_token, active_arc) = registry.insert(first_owner.clone(), 0, now).unwrap();
        let mut idle = Vec::new();
        for id in 1..256 {
            let own = owner(&format!("slot-{id}"), 1, Some(id));
            let (token, cursor) = registry.insert(own.clone(), id, now).unwrap();
            idle.push((token, own));
            drop(cursor);
        }
        let owner_257 = owner("slot-256", 1, Some(256));
        let (token_257, arc_257) = registry.insert(owner_257.clone(), 256, now).unwrap();
        assert!(registry.contains(&active_token, &active_arc));
        assert!(registry.contains(&token_257, &arc_257));
        assert!(registry.lookup(&idle[0].0, &idle[0].1, now).is_none());
        // Cross-owner lookup must not expose or disturb the active owner's cursor.
        assert!(registry.lookup(&active_token, &owner_257, now).is_none());
        assert!(registry.contains(&active_token, &active_arc));
        assert_eq!(registry.entries.len(), CURSOR_CAPACITY);
    }
}
