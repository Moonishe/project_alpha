# Voice, Multi-account, AyuMode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add voice recording, all-online multi-account, and the gated "AyuMode" privacy features (ghost mode, keeping deleted messages, keeping TTL media) to Oxigram with minimal memory footprint.

**Architecture:** Rust backend owns all new behavior (voice transcoding pipeline, per-account connection manager, delete/TTL hooks in the update stream, privacy gates at the two MTProto send sites); Svelte frontend renders recording UI, account switcher, and privacy settings, talking through the existing raw-body invoke + Channel event stream.

**Tech Stack:** Rust + grammers ~0.12 + Tauri 2 + rusqlite; new crates: `symphonia` (decode), `opus` (libopus encode), `ogg` (mux); Svelte 5 + TypeScript.

**Spec:** `docs/superpowers/specs/2026-11-15-voice-and-multiaccount-design.md`

## Global Constraints

- Memory: media and voice pipelines stream to disk/file; never buffer full decoded PCM or full media copies in RAM; per-account footprint target +2–4 МБ.
- Every privacy feature defaults to OFF and is gated in the Rust backend, not the frontend.
- UI strings in Russian, matching existing tone; serde structs camelCase at the IPC boundary.
- New dependencies allowed only: `symphonia`, `opus`, `ogg` (in `src-tauri/Cargo.toml`); everything else uses what is already in the tree.
- No restructuring of existing modules beyond what tasks name; `LICENSE` and the MIT copyright notice stay untouched.
- Every task ends green: `npm run check` (repo root) and `cargo test` (in `src-tauri`).

## Review Focus

1. History resync wiping saved deleted flags — a refetch of a chat must not resurrect or erase `deleted=1` rows. Test in Task 5 (`resync_preserves_deleted_flags`).
2. Events addressed to the wrong account after a switch — every channel event must carry the slot it came from; the frontend must ignore foreign slots. Test in Task 8 (`events_are_tagged_with_their_account`).
3. Ghost mode leaking a read receipt on chat open — with `ghost_read` on and the chat not in exceptions, `mark_read` must send nothing. Test in Task 4 (`ghost_read_blocks_the_read_request`).
4. Migration losing the session of an existing single-account install — the old `oxigram.db` must land in `accounts/<id>/` and still authorize. Test in Task 10 (`old_database_moves_into_accounts_and_keeps_the_session`).
5. Voice conversion buffering the whole recording — convert must consume and produce in fixed-size windows, not grow buffers with input length. Review note in Task 1; test asserts output structure (`convert_roundtrips_a_generated_stream`).

---

### Task 1: Voice transcoder `voice.rs`

**Files:**
- Create: `src-tauri/src/voice.rs`
- Modify: `src-tauri/Cargo.toml` (add `symphonia`, `opus`, `ogg` behind a small comment block)
- Modify: `src-tauri/src/lib.rs` (add `mod voice;`)

**Interfaces:**
- Produces: `pub struct ConvertedVoice { pub ogg: Vec<u8>, pub duration: u32, pub waveform: Vec<u8> }` and `pub fn convert(input: &[u8]) -> Result<ConvertedVoice, UiError>` (container-agnostic: symphonia probe handles webm and ogg inputs). Waveform: exactly 100 bytes, values 0..=31, RMS peaks over equal windows. OGG output: Opus, 48000 Hz, mono, 32000 bits/s.

- [ ] **Step 1: Write the failing tests** in `src-tauri/src/voice.rs` `#[cfg(test)]`:
  - `waveform_peaks_fit_100_bytes_0_to_31` — synthetic PCM sine, asserts length 100 and max ≤ 31.
  - `convert_roundtrips_a_generated_stream` — build an OGG/Opus input in-test using the same `opus`+`ogg` crates (2 s of sine), run `convert`, assert `duration == 2`, ogg output parses as OGG (first bytes `OggS`), `waveform.len() == 100`.
- [ ] **Step 2: Run** `cd src-tauri && cargo test voice::` — expect FAIL (module not implemented).
- [ ] **Step 3: Implement `convert`** streaming: symphonia `Probe` → decode loop packet-by-packet → mix to mono 48 kHz f32 → `opus::Encoder` (32000 bits/s, 20 ms frames) → `ogg::PacketWriter` pages. Fixed-size buffers only. Check symphonia's opus decode feature; if absent in the resolved version, decode opus packets via `opus` crate after symphonia demux — note the choice in a comment.
- [ ] **Step 4: Run** `cargo test voice::` — expect PASS.
- [ ] **Step 5: Commit** `feat: voice transcoder (webm/opus -> ogg/opus, waveform)`.

### Task 2: `send_voice` command and recording UI

**Files:**
- Modify: `src-tauri/src/actions.rs` (`pub async fn send_voice(tg: &Telegram, peer_id: i64, reply_to: Option<i32>, bytes: Vec<u8>) -> Result<MessageRow, UiError>`)
- Modify: `src-tauri/src/commands.rs` (raw-body command `send_voice`, headers `x-peer`, `x-reply-to`, mirroring `send_file`)
- Modify: `src-tauri/src/lib.rs` (register command)
- Modify: `src/lib/ipc.ts` (`sendVoice(peerId: number, blob: Blob, replyTo: number | null): Promise<Message>`, raw invoke with the same headers)
- Create: `src/lib/VoiceRecorder.svelte`
- Modify: `src/views/Chat.svelte` (mic button + recorder panel wiring)
- Modify: `src/lib/ipc.ts` `MESSAGES` (add `NO_MIC`, `MIC_DENIED`, `VOICE_CONVERT_FAILED`)

**Interfaces:**
- Consumes: Task 1 `voice::convert`.
- Produces: `MessageRow` via the existing `actions::upload` + `send_message` path with voice attributes. First check grammers' `media::Attribute::Audio` (in `~/.cargo/registry/src/*/grammers-client-0.12*/src/`): if it exposes `voice`+`duration` but not `waveform`, send via raw TL `messages.sendMedia` with `InputMediaUploadedDocument` + `DocumentAttributeAudio { voice: true, duration, waveform: Some(...) }` — whichever branch, record it in a comment.

- [ ] **Step 1: Write failing Rust test** in `actions.rs` tests module (pure parse part only — full send needs network; test that `send_voice` rejects empty bytes with `VOICE_EMPTY`).
- [ ] **Step 2: Run** `cargo test actions::` — FAIL.
- [ ] **Step 3: Implement** backend `send_voice` (convert → upload → send with attributes → `message_row` + `save_messages`), command, ipc method.
- [ ] **Step 4: Implement UI**: mic button in `Chat.svelte` footer replacing send when `draft.trim()==="" && !editing`; `VoiceRecorder.svelte` panel: `getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,channelCount:1}})`, `MediaRecorder` mime `audio/webm;codecs=opus` → fallback `audio/webm`, timer, `AnalyserNode` pulse, cancel/send buttons, Esc cancels, auto-stop at 10:00 into ready-to-send state; send calls `api.sendVoice` with the accumulated blob and current `replyTo`; `getUserMedia` rejection maps to `MIC_DENIED`/`NO_MIC`.
- [ ] **Step 5: Grant the microphone to WebView2**: in `src-tauri/tauri.conf.json` append ` --use-fake-ui-for-media-stream` to the existing `app.windows[0].additionalBrowserArgs` value (keep every existing flag).
- [ ] **Step 6: Run** `cargo test actions::` and `npm run check` — PASS.
- [ ] **Step 7: Commit** `feat: record and send voice messages`.
- [ ] **Step 5: Run** `cargo test actions::` and `npm run check` — PASS.
- [ ] **Step 6: Commit** `feat: record and send voice messages`.

### Task 3: Backend settings store

**Files:**
- Create: `src-tauri/src/settings.rs`
- Modify: `src-tauri/src/lib.rs` (`mod settings;`, `app.manage(...)`, register commands)
- Modify: `src-tauri/src/tg.rs` (`Telegram` gains `pub settings: std::sync::Arc<Settings>`; constructor signature updated, including tests)
- Modify: `src/lib/ipc.ts` (`AppSettings` type, `getSettings`, `setSetting`)

**Interfaces:**
- Produces: `pub struct AppSettings { pub ghost_read: bool, pub ghost_typing: bool, pub save_deleted: bool, pub save_ttl: bool }` (all `false`), `pub struct Settings` (managed state, internal `Mutex<Option<AppSettings>>` + path), `Settings::new(config_dir: PathBuf)`, `Settings::get() -> AppSettings`, `Settings::set(key: &str, value: bool) -> Result<AppSettings, UiError>` (unknown key → `SETTING_UNKNOWN`), persisted pretty-printed to `config.json`-style `settings.json` beside it. File also gains a private field `active_slot: Option<String>` written later (Task 10) — reserve the field now, not exposed via commands.
- Commands: `get_settings() -> AppSettings`, `set_setting(key: String, value: bool) -> AppSettings`.

- [ ] **Step 1: Failing tests** in `settings.rs`: `defaults_are_all_off`, `roundtrip_and_unknown_key` (set `ghost_read=true`, save, reload from disk, assert; unknown key errors `SETTING_UNKNOWN`).
- [ ] **Step 2: Run** `cargo test settings::` — FAIL.
- [ ] **Step 3: Implement** module + managed state + `Telegram` field + commands + ipc types.
- [ ] **Step 4: Run** `cargo test settings:: tg::` and `npm run check` — PASS.
- [ ] **Step 5: Commit** `feat: backend settings store for privacy features`.

### Task 4: Ghost mode gates and per-chat exceptions

**Files:**
- Modify: `src-tauri/src/store/mod.rs` (`SCHEMA_VERSION` 14 → 15; `if version < 15` block creates table below; Task 5 adds its ALTERs into the same block)
- Modify: `src-tauri/src/store/chats.rs` (`CREATE TABLE ghost_exceptions (peer_id INTEGER PRIMARY KEY) WITHOUT ROWID;` + helpers `ghost_exception(conn, peer_id) -> bool`, `set_ghost_exception(conn, peer_id, on: bool) -> rusqlite::Result<()>`)
- Modify: `src-tauri/src/chats.rs` (`mark_read` at line ~228: gate before `client.mark_as_read`)
- Modify: `src-tauri/src/actions.rs` (`set_typing` gate; `pub async fn toggle_ghost_exception(tg: &Telegram, peer_id: i64, on: bool)`)
- Modify: `src-tauri/src/commands.rs` (`ghost_exception` command)
- Modify: `src-tauri/src/lib.rs` (register)
- Modify: `src/lib/ipc.ts`, `src/views/Main.svelte` (settings modal section «Приватность»: two toggles bound to `getSettings`/`setSetting`), `src/views/DialogList.svelte` (chat context menu item «Не отправлять прочтение здесь» toggling the exception)

**Interfaces:**
- Consumes: Task 3 `Telegram::settings`.
- Produces: gate helper `pub fn send_read(settings: &AppSettings, peer_id: i64, exception: bool) -> bool` in `chats.rs` (pure, unit-tested): `settings.ghost_read && !exception` → `false`.

- [ ] **Step 1: Failing tests** in `store/chats.rs` tests: `ghost_exception_roundtrip`; in `chats.rs`: `ghost_read_blocks_the_read_request` (pure fn: settings on + no exception → false; off → true; on + exception → true).
- [ ] **Step 2: Run** `cargo test chats:: store::` — FAIL.
- [ ] **Step 3: Implement** schema block, helpers, gates in `mark_read`/`set_typing`, `toggle_ghost_exception`, command, settings UI section, context menu item.
- [ ] **Step 4: Run** `cargo test` and `npm run check` — PASS.
- [ ] **Step 5: Commit** `feat: ghost mode with per-chat exceptions`.

### Task 5: Anti-delete storage layer (schema + rows)

**Files:**
- Modify: `src-tauri/src/store/chats.rs`:
  - same `if version < 15` block: `ALTER TABLE messages ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0`, `ADD COLUMN deleted_at INTEGER`, `ADD COLUMN media_path TEXT`
  - `MessageRow` gains `pub deleted: bool` (`#[serde(rename_all="camelCase")]` on the struct already)
  - `pub fn mark_messages_deleted(conn: &mut Connection, channel_peer_id: Option<i64>, ids: &[i32]) -> rusqlite::Result<()>` (UPDATE … SET deleted=1, deleted_at when not already deleted; same channel/elsewhere split as `delete_messages`)
  - `delete_messages` and `sync_history_page` gain a `save: bool` leading param — `true` marks, `false` deletes
  - `load_messages` selects the new columns; `save_messages` uses an upsert that preserves an existing row's `deleted`/`deleted_at`/`media_path` on conflict

**Interfaces:**
- Produces: `MessageRow.deleted: bool` (frontend field `deleted`), `mark_messages_deleted`, `save:`-parameterized delete/sync functions — callers are updated in Task 6; this task keeps callers compiling by passing `false` at existing call sites.

- [ ] **Step 1: Failing tests** in `store/chats.rs` tests: `mark_messages_deleted_keeps_rows`, `resync_preserves_deleted_flags` (save row → mark deleted → `sync_history_page` over its span → still deleted=1), `save_messages_keeps_deleted_row_intact`.
- [ ] **Step 2: Run** `cargo test store::` — FAIL.
- [ ] **Step 3: Implement** migration block, struct field, functions, caller stubs.
- [ ] **Step 4: Run** `cargo test` — PASS (schema version bump covered by existing migrate tests).
- [ ] **Step 5: Commit** `feat: keep deleted messages in the cache (schema v15)`.

### Task 6: Anti-delete runtime, media copy, UI

**Files:**
- Modify: `src-tauri/src/updates.rs` (`run` gains `settings: Arc<Settings>` and `slot: String` params; `Update::MessageDeleted` branch: when `save_deleted`, `mark_messages_deleted` + spawn media copies, else current path)
- Modify: `src-tauri/src/chats.rs` (`pub async fn deleted_media_path(handles, peer_id, message_id) -> Result<String, UiError>`: returns stored `media_path` or error `MEDIA_EMPTY`)
- Modify: `src-tauri/src/lib.rs` (spawn updated; register `deleted_media_path`)
- Create: `src-tauri/src/media_copy.rs` — bounded (semaphore 4) streaming copy: full-file download of a message into `<cache_dir>/media/<slot>/deleted_media/<peer>/<id>.<ext>` then `UPDATE messages SET media_path`
- Modify: `src/lib/ipc.ts` (`Message.deleted: boolean`; `deletedFileUrl(peerId, messageId)`), `src/views/Chat.svelte` (dimmed row + chip «удалено»; deleted event handler marks rows instead of filtering when the message is present; media loading branches to `deletedFileUrl` for deleted rows)

**Interfaces:**
- Consumes: Task 3 `Settings`, Task 5 storage functions.
- Produces: media copy layout `<cache_dir>/deleted_media/<peer_id>/<id>.<ext>`; UiEvent::Deleted semantics unchanged for the frontend when `save_deleted` is off.

- [ ] **Step 1: Failing test** in `media_copy.rs`: `copy_writes_file_and_returns_path` (against a tiny fake stream via the existing download trait if testable offline — otherwise a unit test of the path/extension mapping function `pub fn target_path(cache_dir, peer_id, id, ext)`).
- [ ] **Step 2: Run** `cargo test media_copy::` — FAIL (or PASS for the path test before runtime code exists — keep at least one red test overall in the task).
- [ ] **Step 3: Implement** backend wiring, command, frontend changes.
- [ ] **Step 4: Run** `cargo test` and `npm run check` — PASS.
- [ ] **Step 5: Commit** `feat: keep and display deleted messages with media copies`.

### Task 7: TTL media save

**Files:**
- Modify: `src-tauri/src/chats.rs` (the `MEDIA_EPHEMERAL`/`is_ephemeral` gate sites in `message_image`/`message_file`: when `tg.settings.get().save_ttl`, proceed as with ordinary media)
- Modify: `src-tauri/src/store/chats.rs` (`MessageRow` gains `pub ephemeral: bool` — set from `media::is_ephemeral` in `chats::message_row`, upserted like other fields)
- Modify: `src/lib/ipc.ts` (`Message.ephemeral: boolean`), `src/views/Chat.svelte` (chip «самоуничтожающееся» on such rows)

**Interfaces:**
- Consumes: Task 3 settings; Task 5 row plumbing.
- Produces: nothing new for other tasks.

- [ ] **Step 1: Failing tests**: `store/chats.rs`: `ephemeral_flag_roundtrips`; `chats.rs`: pure `pub fn allow_ephemeral_download(settings: &AppSettings) -> bool`.
- [ ] **Step 2: Run** `cargo test store:: chats::` — FAIL.
- [ ] **Step 3: Implement** gates, flag, chip.
- [ ] **Step 4: Run** `cargo test` and `npm run check` — PASS.
- [ ] **Step 5: Commit** `feat: keep TTL media when enabled`.

### Task 8: Multi-account manager (backend)

**Files:**
- Modify: `src-tauri/src/tg.rs` (rewrite into `Accounts` manager per design: `map: HashMap<String, Account>`, `active`, `adding`; `Account` = current `Connection` fields + `login` + `dialog_cursor` + `uploads` + `ui` + paths; `handles()` → active; login commands target `adding` when set; pending-dir rename procedure: `get_me` → stop pool → close DB → rename → reconnect)
- Modify: `src-tauri/src/updates.rs` (`UiSink.channel` becomes `Channel<Vec<UiEventEnvelope>>`; `pub struct UiEventEnvelope { pub account: String, pub event: UiEvent }`; `run` gains `slot` — events tagged)
- Modify: `src-tauri/src/commands.rs` (all commands unchanged signatures; new: `accounts_list`, `accounts_switch(slot)`, `accounts_add()`, `accounts_cancel_add()`, `accounts_logout(slot)`; `set_unread` becomes manager bookkeeping: total unread across accounts → `mem::UNREAD` + tray)
- Modify: `src-tauri/src/tray.rs` (unread tooltip unchanged API, fed the total)
- Modify: `src-tauri/src/updates.rs` notifications (account name prefix when >1 account)
- Modify: `src-tauri/src/lib.rs` (state type swap; connect all accounts at startup; register commands)
- Modify: `src-tauri/src/store/chats.rs` (`pub fn unread_unmuted(conn) -> u32` count of unmuted dialogs' unread)

**Interfaces:**
- Produces (serde camelCase): `AccountInfo { slot: String, userId: i64, name: String, username: Option<String>, phone: Option<String>, photoId: Option<String>, unread: u32, online: bool }`; `accounts_list() -> Vec<AccountInfo>`; envelope `UiEventEnvelope { account: String, event: UiEvent }`.

- [ ] **Step 1: Failing tests** in `tg.rs` tests (offline, temp dirs): `adding_slot_lifecycle` (add → pending dir exists → simulate authorized session file → finalize renames dir to `<id>`), `events_are_tagged_with_their_account` (two UiSinks → envelope account fields), `unread_total_sums_accounts` (seed two DBs with `unread_unmuted`).
- [ ] **Step 2: Run** `cargo test tg::` — FAIL.
- [ ] **Step 3: Implement** the manager, commands, envelope tagging, unread totals (recompute on Message/Read/Deleted batches, throttled to 1 s), tray feed, notification prefix.
- [ ] **Step 4: Run** `cargo test` — PASS.
- [ ] **Step 5: Commit** `feat: all-online multi-account manager`.

### Task 9: Multi-account frontend

**Files:**
- Modify: `src/lib/ipc.ts` (`AccountInfo`, `UiEventEnvelope` wrapper, `accountsList/switch/add/cancelAdd/logout`, `subscribe` envelope handler, `Message`/event types unchanged otherwise)
- Modify: `src/App.svelte` (login stage renders with «Добавление аккаунта» + cancel → `accountsCancelAdd` when accounts exist)
- Modify: `src/views/Main.svelte` (drawer: секция «Аккаунты» — rows with avatar/name/unread badge/active dot, click → `accountsSwitch` then reload state, context menu → «Выйти», button «Добавить аккаунт»)
- Modify: `src/views/Chat.svelte` + `src/views/DialogList.svelte` (event handling unwraps envelope; foreign account events ignored)

**Interfaces:**
- Consumes: Task 8 commands/envelope.

- [ ] **Step 1: Implement** ipc types and methods, drawer section, add/login/cancel flow, envelope unwrapping.
- [ ] **Step 2: Run** `npm run check` — PASS.
- [ ] **Step 3: Run** `cargo test` — PASS (no backend changes, regression gate).
- [ ] **Step 4: Commit** `feat: account switcher, add and logout in the drawer`.

### Task 10: Migration of existing installs and last-active slot

**Files:**
- Modify: `src-tauri/src/tg.rs` (startup: if legacy `data_dir/oxigram.db` exists → read self user id from `peer_info` (USER_SELF flag via `store::session` helpers or a small SQL read), move the DB into `accounts/<id>/` (fallback `accounts/0`) and the old flat `$APPCACHE/media` tree into `$APPCACHE/media/<id>/`, one-time; restore `active_slot` from `settings.json`, else first account)
- Modify: `src-tauri/src/settings.rs` (`active_slot` field getter/setter — private, used by manager)

**Interfaces:**
- Consumes: Task 8 manager layout.

- [ ] **Step 1: Failing test** in `tg.rs`: `old_database_moves_into_accounts_and_keeps_the_session` (build a legacy DB with session tables + a self-flagged peer row in temp dir → run the migration fn `pub fn migrate_legacy_layout(data_dir) -> Result<Option<String>, UiError>` → assert file moved, session still loads, id dir correct; a second run is a no-op).
- [ ] **Step 2: Run** `cargo test tg::` — FAIL.
- [ ] **Step 3: Implement** migration + active-slot persistence (set on switch/ready).
- [ ] **Step 4: Run** `cargo test` — PASS.
- [ ] **Step 5: Commit** `feat: migrate single-account installs and remember the active account`.

### Task 11: Documentation and final verification

**Files:**
- Modify: `README.ru.md` + `README.md`: features table rows for voice recording, multi-account, privacy features (with «по умолчанию выключено»); replace the «Честная игра» / «Playing fair» section with a «Форк» section stating the divergence from Telegram API ToS, the default-off gates, the ban risk, and credit to Timon2306 per LICENSE; keep build instructions unchanged.
- Modify: `docs/superpowers/specs/2026-11-15-voice-and-multiaccount-design.md` — no changes; add a one-line «Реализовано» note with the final commit hash at the end.

- [ ] **Step 1: Update both READMEs** (Russian first, English mirroring it).
- [ ] **Step 2: Run full gates**: `npm run check`; `cd src-tauri && cargo test`. Both PASS.
- [ ] **Step 3: Commit** `docs: fork README, feature list for voice, accounts, privacy`.
- [ ] **Step 4: Verification dispatch** — `oxigram-verifier` reviews the whole branch per the Review Focus list; fix anything it reports as FAIL, re-run gates.
