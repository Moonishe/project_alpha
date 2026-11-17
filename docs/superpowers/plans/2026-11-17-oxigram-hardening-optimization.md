# Oxigram Hardening + Optimization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix the AyuMode/chat-cache defects found by the dual-agent audit and land the verdicted optimizations, without breaking the QR/proxy/chat-cache wave or the parallel session still finishing it.

**Architecture:** Tauri 2 desktop client: Rust backend (`src-tauri/src/`, grammers 0.12 MTProto, rusqlite cache) + Svelte 5 runes frontend (`src/`). Two waves: Wave 1 touches only files the parallel session is NOT editing; Wave 2 unlocks `tg.rs`/`Main.svelte` after its Task 8 commits. Unread becomes real-time (update task maintains DB counters; the window pushes its live total), ghost-read survives server resyncs, removed chats survive resyncs AND appear in the UI, anti-delete media is copied from the local cache and never evicted.

**Tech Stack:** Rust 2024, grammers-client/session 0.12 (raw TL), rusqlite 0.42 bundled, tokio, Tauri 2 IPC (serde camelCase), Svelte 5 + TypeScript, symphonia/opus/ogg.

**Spec:** the dual-agent audit (memory `oxigram-optimization-audit`, `oxigram-qr-proxy-cache-scope` FIX-LATER + plan gaps) and `oxigram/docs/superpowers/specs/2026-11-16-qr-proxy-chatcache-design.md`. This plan lives OUTSIDE the repo while the parallel session works; move it to `oxigram/docs/superpowers/plans/` after that session finishes.

## Global Constraints

- Cargo gate (exact): `set "PATH=C:\Users\Me\AppData\Local\Temp\w64devkit\w64devkit\bin;%PATH%" && cd src-tauri && cargo test --lib` — MUST be green. Baseline at plan time: **46 passed / 0 failed / 1 ignored**; each task's expected count = baseline + its new tests (re-count if the parallel session added tests first).
- Frontend gate: `npm run check` from repo root — 0 errors / 0 warnings. No frontend test runner exists; frontend tasks verify via the gate + the stated manual reasoning.
- Windows gnu: `cargo test` ONLY with the w64devkit PATH prepend and ONLY `--lib`. Never kill cargo/rustc processes belonging to the parallel session; waiting on the build lock is normal.
- **Wave 1 file blacklist (parallel session owns them until its Task 8 commits): `src-tauri/src/tg.rs`, `src/views/Main.svelte`.** Also do not touch `.superpowers/` or the watcher (`tgforrast/wip-watch/` — it stays running).
- Comments explain WHY (codebase convention). Russian UI strings. serde camelCase at the IPC boundary. No new heavy dependencies. Unit tests must not depend on the network.
- Commit per task from repo root: `git -c user.name="ZCode" -c user.email="zcode@local" commit -m "..."`.
- Agents: at most ONE background agent at a time; CreateSession banned. `[A]` tasks may go to a builder agent (probe `shel`/`proverka` types with a no-tool prompt first; fall back to `general-purpose`); `[C]` tasks are controller-direct. Every agent task gets a read-only review before the next dispatch.
- Schema versions: v16 is taken (`dialogs.removed`). This plan uses v17 (index) and v18 (`ghost_read`). If the parallel session takes a version first, bump accordingly.

## Review Focus

- Ghost-read chat reopened after a reconnect: badge stays 0 until a genuinely new message arrives (Task 15 test).
- Window closed to tray: an incoming message bumps the tray number within the throttle window (Task 16 store test + existing `on_unread` path).
- Chat deleted on ANOTHER device: after a full resync it stays in the archive with readable history (Tasks 19/20 tests).
- «Очистить кэш» with anti-delete media present: `deleted_media/` files survive (Task 22 test).
- An `edited` event for an already-deleted message: the «удалено» chip and preserved media stay (Task 11).

---

# WAVE 1 — safe files (start immediately)

### Task 1: Partial index on messages(id) [A]

**Files:** Modify: `src-tauri/src/store/mod.rs` (SCHEMA_VERSION, migrate)

**Interfaces:** Produces: `SCHEMA_VERSION = 17`; index `messages_by_id` on `messages(id) WHERE peer_id > -1000000000000`.

- [ ] **Step 1: Failing test** — in `store/mod.rs` tests: open a fresh db, `PRAGMA index_list(messages)` contains `messages_by_id`; open a v16-shaped db (create tables, set `user_version=16`, insert a non-channel and a channel message) → after `open`, index exists and `delete_messages(conn, false, None, &[id])` still removes only the non-channel row (reuse the two-ID-space pattern from `store/chats.rs` tests).
- [ ] **Step 2:** Run gate, expect the new test to FAIL (no index yet).
- [ ] **Step 3:** Bump `SCHEMA_VERSION` to 17; add `if version < 17 { tx.execute_batch("CREATE INDEX IF NOT EXISTS messages_by_id ON messages(id) WHERE peer_id > -1000000000000;")?; }` before the `user_version` stamp. WHY comment: account-wide deletion lookups (`WHERE id = ? AND peer_id > ceiling`) cannot use the `(peer_id, id)` PK of the WITHOUT ROWID table.
- [ ] **Step 4:** Gate green (47 passed). **Step 5: Commit** `feat: index account-wide message-id lookups (schema v17)`.

### Task 2: Anti-delete media copied from the local cache first [A]

**Files:** Modify: `src-tauri/src/media_copy.rs`; Test: same file's tests module

**Interfaces:** Consumes: `target_path(cache_dir, peer_id, id, ext)` (existing). Produces: `fn preserve_from_cache(cache_dir: &Path, peer_id: i64, id: i32) -> Option<PathBuf>` — searches `files/{peer}_{id}.{mp4,webm,ogg,mp3,m4a,jpg}` then `messages/{peer}_{id}.{jpg,webp}`, copies the first found to `target_path(...)` with the found extension (create parent dirs; copy via `.part` + rename), returns the target path.

- [ ] **Step 1: Failing test** — temp `cache_dir` with `messages/7_5.jpg` written; `preserve_from_cache(dir, 7, 5)` returns `deleted_media/7/5.jpg`, file exists with identical bytes; a second call is idempotent; with no local files returns `None`.
- [ ] **Step 2:** Gate, expect FAIL. **Step 3:** Implement the helper; in `copy_one`, BEFORE `get_messages_by_id`, call it: on `Some(path)` write `media_path` (existing UPDATE) and return `Ok(())`. WHY comment: a deleted message is usually gone server-side; the cached thumbnail/full file is the reliable source (exteraless mechanism), network stays a best-effort fallback.
- [ ] **Step 4:** Gate green (48 passed; network fallback untouched). **Step 5: Commit** `fix: preserve anti-delete media from the local cache before trying the network`.

### Task 3: Voice transcode off the async worker [A]

**Files:** Modify: `src-tauri/src/actions.rs` (`send_voice`)

- [ ] **Step 1:** Wrap `crate::voice::convert(&bytes)` in `tauri::async_runtime::spawn_blocking(move || crate::voice::convert(&bytes)).await` (map the JoinError to `UiError::internal`); keep the `VOICE_EMPTY` check BEFORE the spawn. WHY comment: CPU-bound transcode must not block a tokio worker.
- [ ] **Step 2:** Gate green (48 passed; `send_voice_rejects_empty_bytes` still first). **Step 3: Commit** `perf: run the voice transcode in spawn_blocking`.

### Task 4: symphonia feature diet [A]

**Files:** Modify: `src-tauri/Cargo.toml` (+ regenerated `Cargo.lock`, commit together)

- [ ] **Step 1:** `symphonia = { version = "0.5", default-features = false, features = ["mkv", "ogg", "pcm", "wav"] }`; add `[target.'cfg(target_os = "macos")'.dependencies] symphonia = { version = "0.5", features = ["isomp4", "aac"] }` (WKWebView records mp4/aac). WHY comment: recordings are webm/opus (mkv demux + opus crate) or ogg/opus; the rest is dead weight in a size-first binary.
- [ ] **Step 2:** Gate green — `convert_roundtrips_a_generated_stream` and `waveform_peaks_fit_100_bytes_0_to_31` MUST pass (ogg path). **Step 3: Commit** `perf: trim symphonia to the formats voice notes actually use`.

### Task 5: Cache the process tree for the title-bar memory figure [A]

**Files:** Modify: `src-tauri/src/mem.rs`

**Interfaces:** Produces: `fn descendants_cached(root: u32, processes: &[(u32,u32)], known: &mut Vec<u32>) -> Vec<u32>` style internal refactor — keep `descendants` public-for-tests unchanged.

- [ ] **Step 1: Failing test** — pure-function test: given a cached tree and a fresh snapshot where one cached PID vanished, the result re-walks; where the snapshot is unchanged, the cached tree is returned without re-walking (assert via a call-counting wrapper or by comparing the returned vec identity path — pick whichever is expressible without timing).
- [ ] **Step 2:** Gate FAIL. **Step 3:** In `show_in_title`'s loop keep a `Option<(Instant, Vec<u32>)>` cache: re-snapshot + re-walk at most every 30 s OR when a cached PID is missing from a cheap liveness check; otherwise reuse. Replace `tree.contains` with a `HashSet` inside `descendants`. WHY comment: a full system process snapshot every 3 s is needless — WebView children are stable.
- [ ] **Step 4:** Gate green (49 passed; existing `descendants_follow_the_whole_subtree` + `measures_at_least_this_process` unchanged). **Step 5: Commit** `perf: cache the process tree behind the title-bar memory figure`.

### Task 6: trim_cache off the hot path + true LRU [A]

**Files:** Modify: `src-tauri/src/chats.rs` (`message_file`, `trim_cache` callers)

- [ ] **Step 1: Failing test** — extend the existing `oldest_files_go_first_and_the_new_one_stays`: after a cache HIT path the file's mtime is refreshed (test the new `touch` helper directly: set an old mtime via `filetime`-free std — use `std::fs::File::set_modified` if available on the toolchain, else test the helper's effect via `trim_cache` ordering with two files whose mtimes are set by writing them with a sleep).
- [ ] **Step 2:** Gate FAIL. **Step 3:** `message_file` early-return (cache hit) touches the file's mtime (best-effort `let _ = ...`); the post-download `trim_cache` call moves into `spawn_blocking`. WHY comments: LRU by mtime only works if reads refresh it; the directory walk must not run on the async worker after every file. `trim_cache` stays scoped to `files/` — NEVER `deleted_media/`.
- [ ] **Step 4:** Gate green (50 passed). **Step 5: Commit** `perf: trim the file cache in spawn_blocking and refresh mtime on hits`.

### Task 7: One SELECT for notification gating [A]

**Files:** Modify: `src-tauri/src/store/chats.rs`, `src-tauri/src/updates.rs` (`UiSink::notify`)

**Interfaces:** Produces: `pub fn muted_and_title(conn: &Connection, peer_id: i64) -> (Option<bool>, Option<String>)` — one `SELECT muted, title FROM dialogs WHERE peer_id = ?1`; missing row → `(None, None)`; empty title → `None` (preserve `dialog_title`'s filter).

- [ ] **Step 1: Failing test** — store test: seeded dialog → `(Some(muted), Some(title))`; empty title → `None`; unknown peer → `(None, None)`.
- [ ] **Step 2:** Gate FAIL. **Step 3:** Implement; `notify` replaces the two calls with one. Keep `is_muted`/`dialog_title` (other callers).
- [ ] **Step 4:** Gate green (51 passed). **Step 5: Commit** `perf: read muted+title in one query for notifications`.

### Task 8: Drop the redundant per-row DELETE in save_dialogs [A]

**Files:** Modify: `src-tauri/src/store/chats.rs` (`save_dialogs`)

- [ ] **Step 1:** Remove `tx.execute("DELETE FROM dialogs WHERE peer_id = ?1", [row.id])?;` inside the row loop — `INSERT OR REPLACE` already resolves the `peer_id` UNIQUE conflict (and the position PK). WHY comment update. Do NOT touch the park/finalize logic.
- [ ] **Step 2:** Gate green — `dialog_pages_keep_server_order`, `full_resync_keeps_removed_chats_when_caching`, `live_pages_do_not_replace_removed_rows` MUST pass unchanged (51 passed). **Step 3: Commit** `perf: let OR REPLACE handle dialog moves (drop the per-row DELETE)`.

### Task 9: Parallel profile fetches [A]

**Files:** Modify: `src-tauri/src/chats.rs` (`peer_info`)

- [ ] **Step 1:** Run the `GetFullUser`/`GetFullChat`/`GetFullChannel` branch and `GetSearchCounters` concurrently with `tokio::join!`; the full-info error still propagates (`?`), the counters stay tolerant (`Err(_) => Vec::new()`). Restructure minimally: compute `counters_fut` before the match, join after. WHY comment: one RTT saved on every profile open.
- [ ] **Step 2:** Gate green (51 passed; network paths compile-checked only). **Step 3: Commit** `perf: fetch profile details and media counters in parallel`.

### Task 10: No full copy of uploaded file bytes [A]

**Files:** Modify: `src-tauri/src/commands.rs` (`send_file`, `send_voice`, `upload_file`), `src-tauri/src/actions.rs` (`upload`, `send_file`, `upload_file`, `send_voice`)

**Interfaces:** Produces: `async fn upload(tg, handles, name: &str, token: &str, bytes: &[u8]) -> Result<Uploaded, UiError>` (Cursor over the borrow implements `AsyncRead`); `actions::send_file(..., bytes: &[u8])`, `actions::upload_file(..., bytes: &[u8])`.

- [ ] **Step 1:** Change the signatures to borrows; commands pass the raw body slice directly (drop `.clone()`); `send_voice` passes `&converted.ogg`. Keep `MAX_SEND_BYTES`/`FILE_EMPTY` checks on `bytes.len()`. WHY comment: a 512 MB upload must not be duplicated in memory.
- [ ] **Step 2:** Gate green (51 passed; `send_voice_rejects_empty_bytes` unchanged). **Step 3: Commit** `perf: upload file bytes by borrow (no 512 MB clone)`.

### Task 11: edited events keep the anti-delete flags [A]

**Files:** Modify: `src/views/Chat.svelte` (`receive`, `edited` arm)

- [ ] **Step 1:** In the `edited` arm, merge instead of replace: `messages = messages.map(m => m.id === edited.id ? { ...edited, deleted: m.deleted || edited.deleted, deletedAt: m.deletedAt ?? edited.deletedAt, mediaPath: m.mediaPath ?? edited.mediaPath, ephemeral: m.ephemeral || edited.ephemeral } : m)`. WHY comment: the network row carries deleted=false; the local anti-delete bookkeeping must survive an edit (DB upsert already preserves it — the UI must match).
- [ ] **Step 2:** `npm run check` 0/0. Manual reasoning: an edit arriving for a flagged row keeps chip + preserved media; a normal edit is unaffected. **Step 3: Commit** `fix: keep anti-delete flags when an edited event replaces a message row`.

### Task 12: Cache the day key [A]

**Files:** Modify: `src/lib/ipc.ts` (`dayKey`)

- [ ] **Step 1:** Memoize `dayKey(unixSeconds)` in a `Map<number, string>` keyed by the LOCAL day start: compute `Math.floor(unixSeconds / 86400)` is WRONG across timezones — key by the timestamp itself but bound the map (clear when > 5000 entries; chats span few distinct days, hits dominate). Simplest correct: `Map<number,string>` keyed by `unixSeconds`, size-capped. WHY comment: `new Date + toDateString` per message pair per rebuild is the hot allocation in Chat's items derivation.
- [ ] **Step 2:** `npm run check` 0/0. **Step 3: Commit** `perf: memoize dayKey (Chat items rebuild hot path)`.

### Task 13: folderUnread with Sets [A]

**Files:** Modify: `src/views/DialogList.svelte` (`folderUnread`)

- [ ] **Step 1:** Build `include`/`exclude` Sets once per folder inside the derivation; count with a single pass over `dialogs` per folder using Set lookups (keep `inFolder`'s rule ORDER: exclude → include → archived/muted/read → kind). Do not change `inFolder` itself (other callers).
- [ ] **Step 2:** `npm run check` 0/0; reasoning: identical membership results, O(F×N) with O(1) lookups instead of O(F×N×k). **Step 3: Commit** `perf: folder unread badges use Set lookups`.

### Task 14: ipc.ts hygiene — progress map + today cache [A]

**Files:** Modify: `src/lib/ipc.ts` (`messageFileUrl`, `formatListDate`)

- [ ] **Step 1:** `fileProgress`: delete the key when the listener set becomes empty AND the cached URL promise settled (track via the `cachedUrl` promise's finally). `formatListDate`: cache today's `toDateString()` with the next local midnight timestamp; recompute only when `Date.now()` passes it.
- [ ] **Step 2:** `npm run check` 0/0; reasoning: a second viewer of the same file still gets progress (key alive while downloading); the date label flips correctly after midnight. **Step 3: Commit** `perf: clean finished progress listeners and cache the today string`.

### Task 15: Ghost-read marker survives server resyncs [C]

**Files:** Modify: `src-tauri/src/store/mod.rs` (v18), `src-tauri/src/store/chats.rs` (`save_dialogs`, new helpers), `src-tauri/src/chats.rs` (`mark_read`)

**Interfaces:** Produces: schema v18 `ALTER TABLE dialogs ADD COLUMN ghost_read INTEGER NOT NULL DEFAULT 0`; `pub fn set_ghost_read(conn: &Connection, peer_id: i64, on: bool)`; `save_dialogs` preserves `unread = 0, ghost_read = 1` for flagged peers across the full-reset OR REPLACE.

- [ ] **Step 1: Failing test** — store test: seed dialogs, `set_ghost_read(2, true)` + `clear_unread(2)`; `save_dialogs(0, &[dialog(2, unread 5)], true/false)` → row 2 keeps `unread = 0` and `ghost_read = 1`; a row without the flag takes the server unread.
- [ ] **Step 2:** Gate FAIL. **Step 3:** v18 migration (same pattern as v16/v17). In `save_dialogs` full-reset path: before the wipe collect `SELECT peer_id FROM dialogs WHERE ghost_read = 1`; after the inserts re-apply `UPDATE dialogs SET unread = 0, ghost_read = 1 WHERE peer_id IN (...)` (small set; WHY comment: under ghost_read the server never learns the read, so its pages resurrect badges — the local marker is the truth until a new message arrives). `mark_read`: when `send_read` is false → `set_ghost_read(peer, true)` alongside `clear_unread`; when true → `set_ghost_read(peer, false)`.
- [ ] **Step 4:** Gate green (52 passed). **Step 5: Commit** `fix: ghost-read badges stay cleared across server dialog resyncs (schema v18)`.

### Task 16: Update task maintains DB unread [C]

**Files:** Modify: `src-tauri/src/store/chats.rs`, `src-tauri/src/updates.rs` (`apply`, `raw_event`)

**Interfaces:** Consumes: v18 `ghost_read`. Produces: `pub fn bump_unread(conn: &Connection, peer_id: i64, delta: i32)` (`UPDATE dialogs SET unread = MAX(0, unread + ?2), ghost_read = 0 WHERE peer_id = ?1`; no row → no-op); `pub fn note_read_inbox(conn: &Connection, peer_id: i64)` (`unread = 0, ghost_read = 0`).

- [ ] **Step 1: Failing tests** — store tests: bump +1/+3/clamp at 0; bump clears ghost_read; bump on unknown peer is a no-op; note_read_inbox zeroes both.
- [ ] **Step 2:** Gate FAIL. **Step 3:** Implement helpers. `apply` `Update::NewMessage`: after `save_messages`, if `!message.outgoing` → `store(db, |c| cache::bump_unread(c, peer_id, 1))`. `raw_event`: add `U::ReadHistoryInbox(read)` → `note_read_inbox` + emit `UiEvent::ReadOutbox`? NO — inbox is the OTHER side reading OUR messages… careful: `ReadHistoryInbox` = we read incoming (from another device) → clear unread, emit nothing new (frontend already gets the dialog sync); `ReadHistoryOutbox` stays as-is. WHY comment: with the window closed the tray must still move — the DB is the tray-mode source of truth.
- [ ] **Step 4:** Gate green (56 passed). **Step 5: Commit** `fix: incoming messages and cross-device reads maintain the cached unread counters`.

### Task 17: set_unread takes the window's live total [C]

**Files:** Modify: `src-tauri/src/commands.rs` (`set_unread`)

**Interfaces:** Consumes: `crate::mem::UNREAD`, `crate::tray::set_unread`. Produces: `pub fn set_unread(app: tauri::AppHandle, unread: u32)` — stores the atomic + sets the tray tooltip directly; NO database sweep.

- [ ] **Step 1:** Replace the command body: `crate::mem::UNREAD.store(unread, Relaxed); crate::tray::set_unread(&app, unread);`. The frontend already sends `{ unread }` (ipc.ts). WHY comment: the window's list is the real-time truth; the DB sweep stays for tray-only mode via `on_unread`. Keep `tg.recompute_unread` for the backend path.
- [ ] **Step 2:** Gate green (56 passed). **Step 3: Commit** `fix: the tray takes the window's live unread total (no per-change DB sweep)`.

### Task 18: UI actions recompute unread + mark_unread persists [C]

**Files:** Modify: `src-tauri/src/actions.rs` (`mark_unread`, `pin_dialog`, `archive`, `clear_history`, `delete_chat`), `src-tauri/src/chats.rs` (`mark_read`, `set_muted`), `src-tauri/src/store/chats.rs`

**Interfaces:** Produces: `pub fn mark_dialog_unread(conn: &Connection, peer_id: i64, on: bool)` (`unread = MAX(unread, 1)` / `unread = 0`).

- [ ] **Step 1: Failing test** — store test for `mark_dialog_unread` both directions (0→1, 5→5, →0).
- [ ] **Step 2:** Gate FAIL. **Step 3:** Implement; `actions::mark_unread` writes it to the cache after the RPC; append `tg.recompute_unread();` after the cache mutations in `mark_unread`, `archive`, `clear_history`, `delete_chat`, `chats::mark_read`, `chats::set_muted` (pin doesn't change unread — skip). WHY comment: these paths never fired `on_unread`; the tray must follow UI actions even with the window closed.
- [ ] **Step 4:** Gate green (57 passed). **Step 5: Commit** `fix: UI chat actions persist unread marks and refresh the tray total`.

### Task 19: Vanished chats become removed automatically [C]

**Files:** Modify: `src-tauri/src/store/chats.rs` (`save_dialogs`, `park_removed_rows`, `finalize_removed_positions`), tests

**Interfaces:** Keeps the existing signatures (`save_dialogs(conn, start, rows, preserve_removed)`, `finalize_removed_positions(conn, live_count)`); semantics upgrade: a full resync with `preserve_removed` provisionally marks ALL rows `removed = 1` and parks them; server-returned rows reset to `removed = 0` via the named-column OR REPLACE; finalize moves the still-removed rows to the tail AND sets `archived = 1, unread = 0, unread_reactions = 0, pinned = 0`.

- [ ] **Step 1: Rewrite/extend tests** — `full_resync_keeps_removed_chats_when_caching`: an EMPTY full page now keeps BOTH chats (the live one vanished server-side → newly removed; assert both survive, the previously-flagged one keeps its flag); revival reset and caching-off purge assertions unchanged. NEW `vanished_chat_keeps_its_data`: seed chat with title/last_text, full resync without it → row survives with title intact and `removed = 1`; finalize zeroes its unread. NEW `interrupted_resync_self_heals`: after a start=0 page without finalize, a second full resync returning the chat resets it to live.
- [ ] **Step 2:** Gate FAIL. **Step 3:** Replace the `DELETE FROM dialogs WHERE removed = 0` + park-removed-only with: `UPDATE dialogs SET removed = 1` (keep unread!) then park ALL rows (existing DESC mechanism, base 1e9). Finalize adds the archive/unread zeroing for still-removed rows. WHY comments: the server's full list is the truth about what still exists — whatever it does not return is gone, and chat caching keeps exactly those; provisional marking self-heals on the next complete sync.
- [ ] **Step 4:** Gate green (60 passed). **Step 5: Commit** `feat: chats that vanish from server sync are kept as removed (chat cache)`.

### Task 20: Removed chats reach the UI on the last page [C]

**Files:** Modify: `src-tauri/src/chats.rs` (`load_dialogs`), `src-tauri/src/store/chats.rs`

**Interfaces:** Produces: `pub fn load_removed(conn: &Connection) -> rusqlite::Result<Vec<DialogRow>>` (`WHERE removed = 1 ORDER BY position`, same column mapping as `load_dialogs`).

- [ ] **Step 1: Failing test** — store test: removed rows come back with `presence: None`, ordered by position.
- [ ] **Step 2:** Gate FAIL. **Step 3:** In `load_dialogs`, when `done` (after `finalize_removed_positions`): append `load_removed` rows whose ids are not already in `rows` to the returned `DialogPage.dialogs`. WHY comment: `Main.loadPage(true)` replaces the frontend list with the page — without this, kept chats are invisible until restart. The frontend needs NO change (reset path takes the page wholesale; the archive filter shows them).
- [ ] **Step 4:** Gate green (61 passed) + `npm run check` 0/0. **Step 5: Commit** `feat: kept removed chats appear in the dialog list after a full sync`.

### Task 21: Channel/supergroup kicks archive the chat [A]

**Files:** Modify: `src-tauri/src/updates.rs` (`raw_event`)

- [ ] **Step 1:** Add arms: `U::Channel(ch)` where `tl::enums::Channel::ChannelForbidden(f)` → if `settings.get().cache_removed_chats` → `store(db, |c| cache::mark_dialog_removed(c, chats::dialog_id(PeerId::channel(f.id)?)))`; same for `U::Chat` with `tl::enums::Chat::ChatForbidden` (basic-group variant beside the existing `ChatParticipants::Forbidden`). Return `None` (no UI event yet — the next sync shows it archived). WHY comment: a kick out of a channel arrives as a forbidden peer, not as participants-forbidden.
- [ ] **Step 2:** Gate green (61 passed; wiring compile-checked, store path already tested). **Step 3: Commit** `feat: cache kicks from channels and forbidden basic groups`.

---

# WAVE 2 — after the parallel session's Task 8 commits (tg.rs / Main.svelte free)

### Task 22: «Очистить кэш» preserves anti-delete media [C]

**Files:** Modify: `src-tauri/src/tg.rs` (`clear_cache`)

**Interfaces:** Produces: `fn clear_cache_tree(dir: &Path)` (free function, testable) — recursive delete SKIPPING any directory named `deleted_media`.

- [ ] **Step 1: Failing test** — temp tree `media/7/{files/a.mp4, messages/b.jpg, deleted_media/7/5.jpg}`; `clear_cache_tree` removes files/messages contents, `deleted_media/7/5.jpg` survives.
- [ ] **Step 2:** Gate FAIL. **Step 3:** Extract + skip; `clear_cache` calls it. WHY comment: preserved attachments of deleted messages are NOT re-fetchable — evicting them breaks anti-delete permanently. `cache_size` keeps counting them (honest disk usage).
- [ ] **Step 4:** Gate green (62 passed). **Step 5: Commit** `fix: clearing the cache never evicts preserved anti-delete media`.

### Task 23: Unread throttle with a trailing edge [C]

**Files:** Modify: `src-tauri/src/tg.rs` (`refresh_unread`, `recompute_unread`, `Inner`)

- [ ] **Step 1:** Add `unread_pending: Arc<AtomicBool>` (or a generation) so a throttled call schedules ONE trailing sweep after the remainder of `UNREAD_EVERY` (spawn a task: sleep, then `recompute_unread`); `recompute_unread` on a busy `try_lock` also schedules the trailing retry instead of silently dropping. WHY comment: the last change in a burst must reach the tray even if no further event arrives.
- [ ] **Step 2:** Gate green (62 passed; timing logic kept simple and unit-testable where expressible). **Step 3: Commit** `fix: unread throttle guarantees a trailing sweep`.

### Task 24: Light DB opens for counters [C]

**Files:** Modify: `src-tauri/src/store/mod.rs`, `src-tauri/src/tg.rs` (`unread_total`, `accounts_list`)

**Interfaces:** Produces: `pub fn open_light(path: impl AsRef<Path>) -> rusqlite::Result<Db>` — `connect()` pragmas only, NO `quick_check`, NO `migrate` (read-only counters; a corrupt file falls back to 0 as today).

- [ ] **Step 1: Failing test** — `open_light` on a fresh path creates the pragmas but does NOT create the cache tables (query `sqlite_master` for `dialogs` → none); `open` still does.
- [ ] **Step 2:** Gate FAIL. **Step 3:** Implement; `unread_total`/`accounts_list` first try the LIVE `Db` from `inner.accounts` via `try_lock` (clone the Arc out, drop the guard before querying), else `open_light`. WHY comment: `quick_check` reads every page — per account per second is the heaviest recurring IO in the app.
- [ ] **Step 4:** Make the heavy sync commands async in `commands.rs`: `accounts_list`, `cache_size`, `clear_cache` become `async fn` wrapping their bodies in `tauri::async_runtime::spawn_blocking` (tg.rs methods stay sync; `State<'_, Telegram>` is Send+Sync). WHY comment: sync commands block Tauri's main thread during tree walks/DB opens.
- [ ] **Step 5:** Gate green (63 passed). **Step 6: Commit** `perf: unread counters reuse live handles, skip quick_check, and run off the main thread`.

### Task 25: One session instance everywhere [C]

**Files:** Modify: `src-tauri/src/tg.rs` (`start_updates`), `src-tauri/src/updates.rs` (`run`, `apply`, `raw_event` signatures), `src-tauri/src/media_copy.rs`

- [ ] **Step 1:** Thread `session: Arc<SqliteSession>` from `start_updates` (it has `connection.session`) through `updates::run` → `apply` → `copy_deleted_media`; drop the `SqliteSession::load` inside `media_copy`. WHY comment: a second instance keeps a second DC cache that drifts from the connection's.
- [ ] **Step 2:** Gate green (63 passed). **Step 3: Commit** `refactor: share the connection's session with the update task and media copies`.

### Task 26: In-memory peer cache [C]

**Files:** Modify: `src-tauri/src/store/session.rs`

- [ ] **Step 1: Failing tests** — `peer()` returns a cached entry without a DB write after `cache_peers`; the cached entry is the MERGED PeerInfo (partial update keeps a previously-known access hash — mirror `store_peers`' `extend_info`); `wipe()` empties the cache; `PeerId::self_user()` resolves via the cached self row; an unknown peer is NOT cached as None (a later `cache_peers` makes it resolve).
- [ ] **Step 2:** Gate FAIL. **Step 3:** Extend `Cache` with `peers: HashMap<i64, PeerInfo>` + `self_id: Option<i64>`; `peer()` checks memory first (self → scan for `is_self`), `store_peers` writes the merged result through, `wipe` clears. WHY comment: `resolve_peer` runs for every picture/send; the DB round-trip per call is pure overhead.
- [ ] **Step 4:** Gate green (68 passed). **Step 5: Commit** `perf: cache peers in memory (write-through, merged, wipe-aware)`.

### Task 27: Batched cache writes per update batch [C]

**Files:** Modify: `src-tauri/src/updates.rs` (`run`, `apply`)

- [ ] **Step 1:** Buffer cache OPERATIONS (save/mark/delete/reactions/read_outbox/bump) in arrival order during the 30 ms window; replay them inside ONE transaction at batch end; spawn `copy_deleted_media` only AFTER the commit. Keep `apply`'s event production unchanged. WHY comment: N commits per burst → 1; order matters — a message saved after its deletion mark would resurrect it unflagged.
- [ ] **Step 2:** Gate green (68 passed) + a store-level test replaying [save, mark-deleted] vs [mark-deleted, save] orderings through the batch helper to pin the ordering invariant. **Step 3: Commit** `perf: one transaction per update batch, operations in arrival order`.

### Task 28: Coalesce picture fetches [C]

**Files:** Modify: `src-tauri/src/chats.rs` (`message_image`), possibly a small coalescer module

- [ ] **Step 1:** Per-peer 50 ms coalescing window: concurrent `message_image` calls for the same peer collect ids; ONE `get_messages_by_id(peer, &ids)` serves them; per-message TTL gate (`describe_with(&msg, allow_ttl)`) and per-id `MEDIA_EMPTY` errors preserved; the downloads semaphore stays per-file; deleted messages never enter the network path (cache-only command unchanged). WHY comment: opening a photo chat fires dozens of single-id RPCs today.
- [ ] **Step 2:** Gate green (68 passed) + unit test for the coalescer's grouping/error-splitting (pure logic, no network). **Step 3: Commit** `perf: batch get_messages_by_id for picture fetches`.

### Task 29: Foreign-account events filtered at send [C]

**Files:** Modify: `src-tauri/src/updates.rs` (`UiSink`), `src-tauri/src/tg.rs` (switch/adopt/pick_active/forget/attach_ui)

**Interfaces:** Produces: `UiSink::set_window_active(&self, on: bool)` (AtomicBool, **default true** — a sink without a manager, as in tests, behaves as active); `send()` returns early when inactive.

- [ ] **Step 1:** Manager marks exactly the active slot's sink window-active on every switch/adopt/pick_active/forget; `attach_ui` marks the current active. Filtering happens ONLY in `send` — `apply()` and `notify_new()` still process EVERY event (per-account cache + backend notifications must not lose foreign events). WHY comment: the window drops foreign envelopes anyway; serializing them is wasted IPC.
- [ ] **Step 2:** Gate green (68 passed) + sink test: inactive sink sends nothing, active sends; both still apply to their caches (existing tagged-events test extended). **Step 3: Commit** `perf: serialize live events only for the window's account`.

### Task 30: One list pass per event batch [C]

**Files:** Modify: `src/views/Main.svelte` (`onevents`/`handleEvent`)

- [ ] **Step 1:** Accumulate the batch's dialog changes into a `Map<id, Partial<Dialog>>` + a lift-order list; apply ONE `dialogs` replacement at batch end preserving: `seen` logic (outgoing || active+focused), late-old-message guard (`message.date < current.lastDate`), unknown-chat `loadPage(true)` fallback, pinned semantics of `lift`. `chat?.receive(event)` stays PER-EVENT (Chat expects each). WHY comment: up to 100 full list copies + re-renders per batch today.
- [ ] **Step 2:** `npm run check` 0/0; reasoning walkthrough: a 100-message burst across 10 chats produces one reorder identical to sequential application. **Step 3: Commit** `perf: apply each event batch to the dialog list in one pass`.

### Task 31: Offline recovery actually recovers [C]

**Files:** Modify: `src-tauri/src/tg.rs` (offline branch, `current_for` me-shortcut, `start_updates`), `src-tauri/src/updates.rs` (first-failure path)

**Background (from the session's own ledger, verified):** TWO stacked defects: (1) `updates::run` exits when the FIRST `stream_updates` fails (updates.rs:255-262, no retry), and `start_updates` consumed the receiver via `updates.take()` (tg.rs:1264) — a simple re-spawn is impossible without re-creating the channel/pool; (2) the offline `Ready` shortcut sets `me = Some`, so later `current_for` calls short-circuit on `me` and never re-check `is_authorized` — recovery freezes until disconnect/restart.

- [ ] **Step 1:** Make the offline path recoverable: either (a) a reconnect supervisor task that, on network return, rebuilds the connection (disconnect + connect + start_updates) — reusing the existing machinery; or (b) make `updates::run` retry the initial `stream_updates` with backoff instead of returning (keep the receiver alive). Prefer (b) if `stream_updates` can be re-awaited with the same receiver; verify against grammers source first. Clear the `me` shortcut for offline-populated connections (e.g. a `me_offline: bool` flag) so `current_for` re-checks authorization once the network is back.
- [ ] **Step 2:** Update the ignored `made_up_keys_are_refused_when_requesting_a_code` to the post-QR reality (first state is NeedQr/NeedPhone, never NeedKeys). Gate green. **Step 3: Commit** `fix: offline accounts recover their update task and re-check authorization`.

### Task 32: QR-wave parked minors [A]

**Files:** Modify: `src-tauri/src/tg.rs` (generation bumps, Y2038 cast), `src-tauri/src/updates.rs` (use the wrapper), `src-tauri/src/chats.rs` (done-branch test seam)

- [ ] **Step 1:** From the session's post-wave backlog: (a) `request_code` bumps `qr_generation` defensively (a future phone-flow entry without backToPhone must not leave a live poller); (b) the `now as i32` cast in the QR expiry check compares in i64 instead (Y2038; the TL `expires` stays i32 by protocol); (c) `updates.rs` calls `mark_dialog_removed` instead of `archive_chat` directly (the wrapper exists for exactly this path — resolves the unused-wrapper/doc mismatch); (d) add a store-level test exercising the `load_dialogs` done-branch contract via `finalize_removed_positions` + `load_removed` composition (the branch itself needs network; pin the store side).
- [ ] **Step 2:** Gate green. **Step 3: Commit** `fix: QR-wave parked minors (generation bump, i64 expiry compare, wrapper use, done-branch coverage)`.
- NOTE: `qr_generation` being global cross-slot (forgetting one slot retires another's poller) is conservative and self-heals via expiry/qr_refresh — leave as-is unless multi-account QR login becomes a real flow.

---

## Deferred (documented decisions)

- **Chat-history virtualization (audit P2.10): DEFERRED.** Breaks scroll anchoring/jump/selection/unread-divider; `content-visibility: auto` already gives most of the win. Revisit only with a data-window design that reloads through the save-aware cache.
- **Removing the frontend `setUnread` effect (audit P1.2): RESOLVED differently.** Tasks 17+18 make the effect the real-time tray source and compensate every backend path — the effect STAYS.
- **Proxy reconnect-on-set:** the session's Task 8 chose the honest hint («после перезапуска»); a live reconnect of all accounts on `set_proxy` is a possible later enhancement, not a defect.
- **`shared_media`/`search_chat`/`mark_read` on removed chats** still hit the network (error/empty, swallowed) — acceptable v1; can serve cache-only later.
- **`archive_chat` emits no live UI event** — the list learns about a kick on the next sync (Task 21 returns None); a `DialogArchived` event is a later enhancement.
- **Incremental `items` construction in Chat** (audit P2.9 second half) — Task 12 lands the dayKey cache (the hot allocation); incremental joined/tail maintenance at prepend boundaries is riskier than its remaining win, revisit only if profiling still shows it.

## Execution

Hybrid per the user's ruling: `[C]` tasks controller-direct; `[A]` tasks via ONE background builder agent at a time (probe `shel` first, fall back to `general-purpose`), each followed by a read-only review (`proverka` or controller). Wave 1 starts only after the parallel session's CURRENT agent (final whole-branch review, dispatched ~00:42) finishes and the user confirms the handover — the session keeps its own post-wave FIX-LATER ledger; its items 1–2 are folded into Task 31, items 6–7 into Task 32, items 3–5 parked/covered there, item 8 is report-only. Do NOT double-implement: re-read `.superpowers/sdd/2026-11-16-qr-proxy-chatcache-fixes/progress.md` and the tree before each task. After all tasks: whole-branch review + gates, then move this plan into the repo and update the memory ledger.

---

# AUTONOMOUS MODE (user ruling 2026-11-17 ~02:00, user asleep)

- Plan CONFIRMED including waves A/B/C below. Work autonomously, NO questions to the user; decide and document.
- Agent fallback: `shel` (GLM) errors or stalls >15 min with zero tool progress → re-dispatch the SAME task to `general-purpose` on the session model (qwen4-max provider). Both fail → controller-direct. MAX 1 background agent at a time still holds.
- Irreversible-action features (TTL burn) and private-data features (spy reads): controller-direct OR agent + mandatory controller diff review before commit acceptance.
- Gates green per task; pathspec commits; NO amend/rebase/reset (shared-repo rule, even solo — the pinned watcher session may inspect).
- Blocked on live-network verification → mark PENDING-LIVE-TEST in the ledger and move on; never wake the user.
- After EACH wave: gates + review agent; after ALL waves: whole-branch audit by a general-purpose agent on the session model, move this plan into `oxigram/docs/superpowers/plans/`, update memory.
- Already DONE before these waves (do not redo): clear_cache spares deleted_media (T22), media_copy local-first (T2), Ctrl+V/drag&drop (already wired in Chat.svelte), folder tabs (already wired in DialogList).

# WAVE A — cheap wins (after phase 3 + current-wave final review)

### Task 33: prepare_cached on hot queries [A]
**Files:** `src-tauri/src/store/chats.rs`, `src-tauri/src/store/session.rs`. Replace `conn.prepare`/`tx.prepare` with `prepare_cached` in save_messages, load_messages, load_dialogs, bump_unread, mark_messages_deleted, delete_messages, read_peer/write_peer paths. rusqlite caches statements per connection. Gate green. Commit `perf: cache prepared statements on the hot cache paths`.

### Task 34: busy_timeout + WAL checkpoint [A]
**Files:** `src-tauri/src/store/mod.rs` (connect: `PRAGMA busy_timeout=5000`), `src-tauri/src/tg.rs` or a small idle task: `PRAGMA wal_checkpoint(PASSIVE)` per account DB every ~5 min (spawn one interval task at setup; skip when a write txn is active — PASSIVE never blocks). WHY: WAL grows unbounded today; concurrent light readers can hit SQLITE_BUSY. Gate green. Commit `fix: bound WAL growth and survive concurrent readers (busy_timeout, passive checkpoints)`.

### Task 35: One ID-space helper [A]
**Files:** `src-tauri/src/store/chats.rs` (pub const CHANNEL_ID_CEILING exists — make it the single source), `src-tauri/src/updates.rs` (inline -1_000_000_000_000 → the const), `src/lib/ipc.ts` hasOwnMessageIds stays the TS mirror with a comment pointing at the Rust const. Add a Rust helper `pub fn is_channel_peer(peer_id: i64) -> bool` and use it in the delete/mark paths. Gate green. Commit `refactor: single source of truth for the channel ID ceiling`.

### Task 36: Forward without author [A]
**Files:** `src-tauri/src/actions.rs` (forward), `src-tauri/src/commands.rs`, `src/lib/ipc.ts`, `src/lib/ForwardPicker.svelte`. grammers `forward_messages` may not expose drop_author → raw `tl::functions::messages::ForwardMessages { drop_author: Some(true), .. }` when the toggle is on (keep grammers path for the default). UI: checkbox «Без автора» in ForwardPicker; api.forwardMessages gains a dropAuthor param. Gate green + npm check. Commit `feat: forward messages without the author (drop_author)`.

### Task 37: Per-chat ghost-typing exceptions [A]
**Files:** `src-tauri/src/store/mod.rs` (v19: `ghost_typing_exceptions` table mirroring ghost_exceptions), `src-tauri/src/store/chats.rs` (ghost_typing_exception/set_ghost_typing_exception), `src-tauri/src/actions.rs` (set_typing checks the exception), `src-tauri/src/commands.rs` (ghost_typing_exception/ghost_typing_exceptions commands), `src/lib/ipc.ts`, `src/views/DialogList.svelte` (menu item mirroring the read-exception toggle). Settings unchanged (global ghost_typing stays). Gate green + npm check. Commit `feat: per-chat exceptions for ghost typing`.

### Task 38: Proxy change reconnects without restart [C]
**Files:** `src-tauri/src/commands.rs` (set_proxy becomes async), `src-tauri/src/tg.rs` (new `reconnect_all`: for each connected account disconnect + connect + start_updates, reusing the adopt machinery; skip accounts mid-login), `src/views/Main.svelte` (hint back to «применяется сразу»). Careful: inner lock ordering, active slot preserved, QR login state untouched. Gate green + npm check. Commit `feat: proxy changes reconnect every account immediately`.

# WAVE B — AyuMode feature suite

### Task 39: Edit history (revisions) [A + controller review]
**Files:** `src-tauri/src/store/mod.rs` (v20: `edited_message(peer_id, message_id, text, entities, date, saved_at)`), `src-tauri/src/store/chats.rs` (save_revision/load_revisions), `src-tauri/src/updates.rs` (MessageEdited arm: read the OLD row before the upsert, archive it when text/entities differ), `src-tauri/src/commands.rs` (message_revisions), `src/lib/ipc.ts`, `src/views/Chat.svelte` (menu «История правок» + a simple revision list modal). v1 text-only; media revisions later. Gate green + npm check. Commit `feat: keep message edit history (AyuMode revisions)`.

### Task 40: Spy reads + last-seen tracker [C]
**Files:** `src-tauri/src/store/mod.rs` (v21: `read_receipts(peer_id, max_id, at)`, `last_seen(peer_id, at, kind)`), `src-tauri/src/store/chats.rs`, `src-tauri/src/updates.rs` (ReadHistoryOutbox → log receipt; UserStatus → upsert last_seen), `src-tauri/src/commands.rs` (chat_receipts/contact_last_seen), `src/lib/ipc.ts`, UI: «прочитано в HH:MM» line in the chat header/info panel + last-seen in Contacts. Private data: controller-direct. Gate green + npm check. Commit `feat: spy reads and last-seen tracking (AyuMode)`.

### Task 41: Ghost online + offline-after-send [A + controller review]
**Files:** `src-tauri/src/settings.rs` (ghost_online bool, serde default off), `src-tauri/src/actions.rs` + `src-tauri/src/chats.rs` (after a successful send_message/send_file/send_voice/send_album: if ghost_online → spawn a 1 s-delayed `account::UpdateStatus { offline: true }` raw invoke; one pending task per account, coalesce), `src/views/Main.svelte` (third privacy toggle «Не показывать онлайн»), `src/lib/ipc.ts`. WHY: sending reveals online; the offline packet closes the window (Nagram mechanism). Gate green + npm check. Commit `feat: ghost online — offline packet after every send`.

### Task 42: Manual TTL burn [C]
**Files:** `src-tauri/src/chats.rs` (burn_ephemeral: preserve media first when save_ttl via the media_copy local path, then incoming → `messages::ReadMessageContents { id }` (starts the server destroy timer), outgoing → deleteMessages revoke), `src-tauri/src/commands.rs`, `src/lib/ipc.ts`, `src/views/Chat.svelte` (menu «Сжечь сейчас» on ephemeral messages + Confirm dialog — IRREVERSIBLE). Controller-direct (irreversible action). Gate green + npm check. Commit `feat: manual burn for self-destructing media (preserve first)`.

### Task 43: Stripped thumbnails — instant previews [C]
**Files:** `src-tauri/src/chats.rs`/`media.rs` (MessageRow gains `stripped: Option<String>` base64 from PhotoStrippedSize when present), `src/lib/stripped.ts` (NEW: Telegram stripped-JPEG decoder → data URL; port the known algorithm, test vectors), `src/lib/MessageImage.svelte` (show the decoded blurry placeholder instantly while the real thumbnail downloads), `src/lib/ipc.ts` type. Store: stripped bytes persisted with the message row (v22 column) so cache loads get placeholders too. Controller-direct (algorithm correctness). Gate green + npm check + decoder unit tests (vitest arrives in T48; until then a Rust-side or standalone test harness). Commit `feat: instant stripped-JPEG previews while thumbnails load`.

# WAVE C — reliability & infrastructure

### Task 44: Update catch-up [C]
**Files:** `src-tauri/src/updates.rs` (UpdatesConfiguration { catch_up: true }), verify grammers replays difference; the batched writes (T27) absorb the flood. PENDING-LIVE-TEST: long-offline reconnect scenario. Commit `feat: catch up on missed updates after reconnect`.

### Task 45: Message cache budget [A]
**Files:** `src-tauri/src/store/chats.rs` (after sync_history_page/save_messages: per-peer cap ~5000 LIVE rows — `DELETE ... WHERE peer_id=? AND deleted=0 AND id < (threshold)`; deleted=1 rows NEVER trimmed), test pins the anti-delete exemption. Commit `feat: bound the per-chat message cache (anti-delete rows exempt)`.

### Task 46: Parallel account connect [C]
**Files:** `src-tauri/src/tg.rs` (connect_all: collect slots, release the inner lock, join_all the per-account current_for equivalents with per-slot locking, reassemble). Careful with active-slot pick and adding state. Commit `perf: connect accounts in parallel at startup`.

### Task 47: tracing + task panic logging [A]
**Files:** Cargo.toml (tracing, tracing-subscriber, tracing-appender), `src-tauri/src/lib.rs` (init file+stderr subscriber in setup), replace eprintln! across modules with tracing::warn!/error!, a `spawn_logged` helper wrapping async_runtime::spawn that logs JoinError panics; migrate the scattered spawns. Commit `feat: structured logging to file; spawned-task panics no longer die silently`.

### Task 48: Frontend unit tests (vitest) [A]
**Files:** package.json (vitest dev dep), extract pure logic to `src/lib/logic.ts` (inFolder, dayKey, edited-merge, batch coalescing core from Main.svelte), tests for: folder rule order, dayKey caching, ghost-flag merge, batch one-pass equivalence vs sequential, stripped decoder vectors (T43). `npm run test` script; CI note. Commit `test: vitest coverage for the pure frontend logic`.

### Task 49: Generated IPC types (ts-rs) [C, LAST]
**Files:** Cargo.toml (ts-rs), derive TS on the IPC structs, generate `src/lib/generated-types.ts`, ipc.ts re-exports instead of hand-mirrored types. Do LAST (churns ipc.ts; conflicts with every feature commit otherwise). Gate green + npm check. Commit `refactor: generate IPC types from Rust (ts-rs), drop the hand mirror`.

### Deferred (unchanged)
Chat-history virtualization (RISKY — data-window design later); secret chats / SQLCipher / native MTProto proxy (strategic projects, separate specs).