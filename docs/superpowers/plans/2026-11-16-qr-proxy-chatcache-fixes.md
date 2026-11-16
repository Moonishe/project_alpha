# QR / Proxy / Chat-cache Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix the 8 real defects in the freshly committed QR-login / proxy / chat-cache features so they work end-to-end.

**Architecture:** Oxigram is a Tauri 2 app: Rust backend (`src-tauri/src/`, grammers 0.12 MTProto) + Svelte 5 frontend (`src/`). Login flows live in `tg.rs` (Accounts manager), dialog/message cache in `store/chats.rs` (SQLite), settings in `settings.rs` (JSON file). The QR login exports a token via raw TL and polls for the scan; the proxy is a Socks5 URL in `ConnectionParams`; chat caching archives dialogs instead of dropping them.

**Tech Stack:** Rust 2024, grammers-client 0.12 (raw TL via `client.invoke`, `invoke_in_dc`), rusqlite (bundled), Tauri 2 IPC (serde camelCase), Svelte 5 runes + TypeScript.

**Spec:** `docs/superpowers/specs/2026-11-16-qr-proxy-chatcache-design.md`

## Global Constraints

- Tests: `set "PATH=C:\Users\Me\AppData\Local\Temp\w64devkit\w64devkit\bin;%PATH%" && cd src-tauri && cargo test --lib` — MUST be green (currently 44 passed).
- Frontend: `npm run check` from repo root — MUST be 0 errors / 0 warnings.
- Windows gnu toolchain: `cargo test` only with the w64devkit PATH prepend and only `--lib` (MinGW cdylib export-ordinal limit).
- Comments explain WHY (codebase convention). Russian UI strings. serde camelCase at the IPC boundary.
- Memory: no new heavy dependencies; QR SVG is a small string.
- Commit per task, one task per agent dispatch. Commit as: `git -c user.name="ZCode" -c user.email="zcode@local" commit -m "..."` from the repo root `C:\Users\Me\Desktop\tgforrast\oxigram`.
- Unit tests must not depend on the network: the existing `adding_slot_lifecycle` test tolerates offline (NeedPhone) and online (NeedQr) outcomes; keep that pattern.

## Review Focus

- Offline fresh install: state() must return a login screen (NeedQr or NeedPhone), never an error.
- A second `accounts_add` while a QR is on screen must reuse the pending slot without a second poller spawn.
- Proxy field: `"socks5://h:1/x"` rejected; `""` clears; `"127.0.0.1:9050"` normalized — tests already exist, keep them passing.
- A chat deleted on another device (dialog gone from server sync) must stay locally when `cache_removed_chats` is on.
- Opening a locally-kept (removed) chat must not wipe its cached history even when `save_deleted` is off.

---

### Task 1: Real Telegram Desktop api_hash (P0)

**Files:**
- Modify: `src-tauri/src/config.rs:55` (DEFAULT_API_HASH constant)

**Interfaces:**
- Consumes: nothing.
- Produces: `config::default_keys()` returning working keys (api_id 2040, api_hash `b18441a5434e907746766487968e778a`); QR export on a fresh install now succeeds online.

- [ ] **Step 1: Replace the placeholder hash**

In `src-tauri/src/config.rs`, the constant `DEFAULT_API_HASH` is currently the fabricated placeholder `"b18441a5b0a6f2e8b6e6b6e6b6e6b6e6"` (repeating `b6e6` pattern). Replace with the real Telegram Desktop hash: `"b18441a5434e907746766487968e778a"`. Keep the doc comment above it, but rewrite it to say these are the public Telegram Desktop keys (api_id 2040 / hash b18441a5…), sourced from Telegram's open-source client and widely embedded in third-party clients.

- [ ] **Step 2: Run tests**

Run the gate command. Expected: 44 passed (no test asserts the hash value; `config` tests only check shape).

- [ ] **Step 3: Commit**

```bash
git add src-tauri/src/config.rs
git -c user.name="ZCode" -c user.email="zcode@local" commit -m "fix: embed the real Telegram Desktop api_hash (was a fabricated placeholder)"
```

---

### Task 2: QR DC-migration completes the login (P0)

**Files:**
- Modify: `src-tauri/src/tg.rs` — `qr_poll_loop` (around line 379-407) and the `Login::Qr` variant (around line 132-141)

**Interfaces:**
- Consumes: `client.invoke_in_dc(dc_id, &request)` (grammers, generates the new DC's auth key), `SqliteSession` (trait `set_home_dc_id`; the concrete handle is `connection.session: Arc<SqliteSession>`).
- Produces: after a MigrateTo import succeeds on the new DC, the session's home DC is set to `migrate.dc_id`, so `get_me`/`is_authorized` hit the right DC and the login finishes.

Background (verified): grammers only sets the home DC inside its phone-login helpers; the raw QR path leaves `home_dc` pointing at the export DC, so after migration every later call 401s and the login can never complete.

- [ ] **Step 1: Pass the session to the poll loop**

Change `qr_poll_loop`'s signature to also take `session: Arc<SqliteSession>` (import `crate::store::session::SqliteSession` if not in scope). In `start_qr_login`, pass a clone of the connection's session. Note `start_qr_login` receives `client: &Client`; the session is NOT reachable from it — so change `start_qr_login` to take the whole `&Connection` (or `session: &Arc<SqliteSession>` as a second parameter) and update its two call sites (`current_for`, `qr_refresh`) to pass `&connection.session`.

- [ ] **Step 2: Set the home DC after a successful migration import**

In `qr_poll_loop`'s `MigrateTo` arm, after `invoke_in_dc(migrate.dc_id, ImportLoginToken{migrate.token})` returns `Ok(LoginToken::Success(_))` and before `break`, call `session.set_home_dc_id(migrate.dc_id)`. It returns a `BoxFuture` — await it and ignore the result (`let _ = ...await;`). Comment: the phone flow sets the home DC inside grammers' sign-in helpers; the raw QR path must do it by hand or every later call hits the export DC and 401s.

- [ ] **Step 3: Run tests**

Run the gate command. Expected: 44 passed (offline: ExportLoginToken fails before any of this runs).

- [ ] **Step 4: Commit**

```bash
git add src-tauri/src/tg.rs
git -c user.name="ZCode" -c user.email="zcode@local" commit -m "fix: set home DC after QR DC-migration so the login can complete"
```

---

### Task 3: Phone fallback from the QR screen sticks (P1)

**Files:**
- Modify: `src-tauri/src/tg.rs` — `Login` enum, `back_to_phone`, `current_for`

**Interfaces:**
- Consumes: nothing new.
- Produces: `Login::Phone` variant (unit); `back_to_phone` sets it; `current_for` shows NeedPhone while it is set; `request_code` clears it (back to `CodeSent`).

- [ ] **Step 1: Add the variant and route it**

Add `/// The user chose the phone flow from the QR screen; keep showing the phone form even though no session exists.` `Phone` to the `Login` enum. In `back_to_phone`, instead of `Login::Idle`, set `Login::Phone`. In `current_for`'s login match, add an arm `Login::Phone => return Ok(UiState::NeedPhone)` before falling through to the QR logic. Leave `request_code`'s transition (`Login::Idle` → `CodeSent`) untouched: `std::mem::replace` in `request_code`/`submit_code` replaces ANY variant with `CodeSent`/`Idle` respectively — verify with a grep that `request_code` uses replace-or-default semantics (it matches on the old value only to error on WRONG_STAGE; check whether its `let Login::CodeSent...` pattern only matches CodeSent — if so, extend the match to also accept `Phone` and `Idle` so the phone flow can start).

Check the actual pattern in `request_code` first; the goal is: from `Login::Phone`, `request_code(phone)` must succeed (not WRONG_STAGE).

- [ ] **Step 2: Run tests**

Run the gate command. Expected: 44 passed.

- [ ] **Step 3: Commit**

```bash
git add src-tauri/src/tg.rs
git -c user.name="ZCode" -c user.email="zcode@local" commit -m "fix: keep the phone-flow choice from the QR screen (no QR loop-back)"
```

---

### Task 4: QR auto-refresh on expiry (P1)

**Files:**
- Modify: `src-tauri/src/tg.rs` — `Login::Qr` variant, `current_for`'s Qr arm, `start_qr_login`
- Modify: `src/views/Login.svelte` — QR branch

**Interfaces:**
- Consumes: `login.expires` (unix seconds from `auth.loginToken`).
- Produces: `Login::Qr { svg, scanned, expires: i32 }`; `UiState::NeedQr { token, expires }` with the real expiry; the Svelte screen shows a countdown and re-renders from `checkQr` when it hits zero (backend re-exports the token when expired).

- [ ] **Step 1: Store the expiry in Login::Qr**

Add field `expires: i32` to `Login::Qr`. `start_qr_login` sets it from `login.expires`. In `current_for`'s `Login::Qr` arm, before returning `NeedQr`, check `expires != 0 && expires <= now` (use `std::time::SystemTime::now().duration_since(UNIX_EPOCH)` seconds as i32; import from `std::time`): if expired, fall through to `start_qr_login` (set `login = Login::Idle` first so the logic below runs) — i.e. re-export a fresh token instead of returning the stale QR. Return the fresh state. If not expired, return `NeedQr { token: svg, expires }`.

- [ ] **Step 2: Frontend countdown**

In `Login.svelte`'s QR branch: display seconds left (`Math.max(0, expires - now)`), a `secondsLeft` $state updated by the existing 2s `checkQr` interval (recompute inside the interval callback; initialize from the state's `expires` when the QR screen mounts). When `secondsLeft` hits 0, the next `checkQr` returns a fresh QR (`onstate` re-renders it). No new timer needed. Russian label: `Код обновится через {secondsLeft} с`.

- [ ] **Step 3: Run gates**

Run the cargo gate (44 passed) and `npm run check` (0/0).

- [ ] **Step 4: Commit**

```bash
git add src-tauri/src/tg.rs src/views/Login.svelte
git -c user.name="ZCode" -c user.email="zcode@local" commit -m "feat: auto-refresh the QR code when its token expires"
```

---

### Task 5: Chat-cache survives dialog resync (P1)

**Files:**
- Modify: `src-tauri/src/store/chats.rs` — schema v15→v16 migration + `save_dialogs` + new helper
- Modify: `src-tauri/src/chats.rs` — `load_dialogs`

**Interfaces:**
- Consumes: `Settings::get().cache_removed_chats` (read via `tg.settings`).
- Produces: `cache::mark_dialog_removed(conn, peer_id) -> rusqlite::Result<()>` (sets `removed = 1` on the dialog row, `archived = 1`, `unread = 0`, `pinned = 0`); `DialogRow` serialization UNCHANGED at the IPC boundary (the flag stays internal; archived already flows to the UI). `archive_chat` keeps its signature but now also sets `removed = 1`. `save_dialogs(start=0)` (a full resync) preserves `removed = 1` rows instead of deleting them (when `cache_removed_chats` is on — pass the flag in, or read the setting inside the store layer via a new parameter `preserve_removed: bool`).

- [ ] **Step 1: Schema v16: `removed` column**

In `store/chats.rs` find the schema/migration block (search `version < 15` — v15 added ghost_exceptions). Add a v16 migration: `ALTER TABLE dialogs ADD COLUMN removed INTEGER NOT NULL DEFAULT 0`. Bump the user_version to 16. Follow the exact pattern of the existing migrations (same style, inline SQL).

- [ ] **Step 2: `archive_chat` marks removed**

Extend `archive_chat` to also `SET removed = 1`. Add `pub fn mark_dialog_removed(conn, peer_id)` as a thin wrapper (same UPDATE) for the update-task path.

- [ ] **Step 3: Full resync preserves removed dialogs**

`save_dialogs` currently deletes rows from `start` onward. When `preserve_removed` (new parameter; callers: `chats.rs::load_dialogs` passes `tg.settings.get().cache_removed_chats`) is true, the DELETE must keep `removed = 1` rows: change the DELETE to `DELETE FROM dialogs WHERE position >= ?start AND removed = 0` (check the actual column name for ordering — read the current SQL first; if dialogs are keyed differently, adapt so a full resync does not purge removed rows while still replacing normal ones). Inserted rows: keep the plain INSERT (a removed chat that comes back from the server as a live dialog will overwrite via upsert/replace semantics — verify the insert uses `INSERT OR REPLACE` or similar; if plain INSERT, ON CONFLICT must reset `removed = 0` for live dialogs).

- [ ] **Step 4: Store test**

Add a store test in `store/chats.rs` tests module (follow the existing test style, e.g. the ghost-exception roundtrip): insert a dialog, `mark_dialog_removed`, then `save_dialogs(conn, 0, &[], true)` (empty page, full reset) and assert the row survives with `removed = 1`; with `preserve_removed = false` assert it is gone. Follow the existing test naming/commit style.

- [ ] **Step 5: Run tests**

Run the gate command. Expected: 45 passed (44 + 1 new).

- [ ] **Step 6: Commit**

```bash
git add src-tauri/src/store/chats.rs src-tauri/src/chats.rs
git -c user.name="ZCode" -c user.email="zcode@local" commit -m "feat: keep removed chats through a full dialog resync (chat cache)"
```

---

### Task 6: Opening a removed chat keeps its history (P1)

**Files:**
- Modify: `src-tauri/src/chats.rs` — `history()` and/or `sync_history_page`

**Interfaces:**
- Consumes: `cache_removed_chats` setting; `cache::dialog_is_removed(conn, peer_id) -> bool` (add next to `mark_dialog_removed`: `SELECT removed FROM dialogs WHERE peer_id = ?`).
- Produces: opening a locally-kept removed chat never wipes its cached messages.

- [ ] **Step 1: Read the sync path**

Read `chats.rs::history` and `store/chats.rs::sync_history_page`. Identify where a server page is saved with `save:` semantics that DELETE cached rows outside the returned span (the anti-delete work added a `NOT IN` guard when `save_deleted` is on — find it).

- [ ] **Step 2: Gate the destructive sync**

In `history()`, before syncing from the server, check `dialog_is_removed`: if true (and `cache_removed_chats` on — the flag is only ever set when the setting was on, so checking the dialog flag alone is enough; comment this), skip the server sync and return the cached page (the chat is gone server-side; the local copy is all there is). If the cached page is empty (nothing was cached), return it as-is. Keep mark_read etc. untouched.

- [ ] **Step 3: Run tests**

Run the gate command. Expected: 45 passed.

- [ ] **Step 4: Commit**

```bash
git add src-tauri/src/chats.rs src-tauri/src/store/chats.rs
git -c user.name="ZCode" -c user.email="zcode@local" commit -m "fix: opening a cached removed chat serves the local history (no wipe)"
```

---

### Task 7: Poller lifecycle hardening (P2)

**Files:**
- Modify: `src-tauri/src/tg.rs` — `qr_poll_loop`, `Login::Qr`, `back_to_phone`, `accounts_cancel_add` path (via `forget_account`/`disconnect`)

**Interfaces:**
- Consumes: nothing new.
- Produces: the poll loop exits on `InvocationError::Dropped`; a canceled/replaced login stops its poller task.

- [ ] **Step 1: Dropped exits the loop**

In `qr_poll_loop`, add an arm before the generic `_ => continue`: `Err(InvocationError::Dropped(_)) => return` — after a disconnect the request will never complete; polling every 3s forever is a leak. Also treat repeated hard transport errors the same way only if trivially expressible; otherwise leave them.

- [ ] **Step 2: Abort the poller on replace/cancel**

Store the poll task handle in the `Login::Qr` variant: `poller: tokio::sync::Mutex<Option<JoinHandle<()>>>` is overkill — instead add a `generation: u64` (an AtomicU64 on the manager, or a counter in Inner) captured by the loop, checked after each sleep: `if generation != current { return; }`. `start_qr_login` bumps the generation each run; `back_to_phone` (Task 3's `Login::Phone`) and `forget_account` bump it too. This replaces the "old poller flips a flag nobody reads" pattern. Implement with a single `AtomicU64` field on `Accounts` (e.g. `qr_generation`), cloned into the loop by value.

- [ ] **Step 3: Run tests**

Run the gate command. Expected: 45 passed.

- [ ] **Step 4: Commit**

```bash
git add src-tauri/src/tg.rs
git -c user.name="ZCode" -c user.email="zcode@local" commit -m "fix: stop stale QR pollers (generation counter, Dropped exits)"
```

---

### Task 8: Offline Ready fallback starts the update task + hint text (P2)

**Files:**
- Modify: `src-tauri/src/tg.rs` — the offline `Err(_) =>` branch in `current_for`
- Modify: `src/views/Main.svelte` — proxy hint (line ~1194 area, the "Чаты и сеть" section)

**Interfaces:**
- Consumes: `read_account_file`, `Me::from(&AccountFile)`, `start_updates`.
- Produces: an offline account shows its chats (from cache) and reconnects when the network returns.

- [ ] **Step 1: Populate `connection.me` offline**

In the offline `Err(_)` branch of `current_for` (after `read_account_file` succeeds): set `connection.me = Some(me.clone())` before returning `Ready`, and call `self.start_updates(inner, slot)`. The update task will fail to connect offline but keeps retrying with backoff (verify by reading `updates::run`'s reconnect loop — it should re-run; if it exits on first failure, note that in the report and leave as-is with a comment).

- [ ] **Step 2: Proxy hint**

In `Main.svelte`, change the proxy hint from «Прокси применяется при следующем подключении. Пустое поле — прямое соединение.» to «Прокси применяется после перезапуска приложения. Пустое поле — прямое соединение.»

- [ ] **Step 3: Run gates**

Cargo gate (45 passed) + `npm run check` (0/0).

- [ ] **Step 4: Commit**

```bash
git add src-tauri/src/tg.rs src/views/Main.svelte
git -c user.name="ZCode" -c user.email="zcode@local" commit -m "fix: offline accounts keep their update task; honest proxy hint"
```
