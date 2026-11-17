# Oxigram Wave D — six reference features Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Port six features from refs/exteraless + refs/nagram into oxigram: link-tracking removal + filter management, forward date, poll results before voting, unlimited local pins, exact (unrounded) numbers, seconds in timestamps.

**Architecture:** Reference mechanisms studied controller-direct (see Mechanisms below). Frontend-only features (tracking cleaner, numbers, seconds) live in `src/lib` with vitest coverage; backend features (forward header, polls, pins) extend `MessageRow`/`DialogRow` + schema v23 + raw-TL paths, following the existing extraction/replay patterns. Settings grow by six booleans in `AppSettings` (ts-rs exported, Eq-guarded).

**Tech Stack:** Rust (tauri 2, grammers 0.12 raw TL, rusqlite), Svelte 5, TypeScript, vitest, ts-rs. New dep: `tauri-plugin-http` (filter download only, scoped to one URL).

**Spec:** user request 2026-11-17 («убрать трекинг из ссылок, фильтр трекинга, дата пересылки, результаты до голосования, бесконечное закрепление, не округлять числа, показывать секунды») + reference code:
- `refs/exteraless/TMessagesProj/src/main/kotlin/app/exteraless/links/{LinkCleaner,UrlCleaner,AdGuardRule}.kt`
- `refs/exteraless/.../assets/adguard_url_tracking.txt` (bundled AdGuard filter 17)
- `refs/{exteraless,nagram}/.../helpers/MessageHelper.{java,kt}` `showForwardDate` (gate `NaConfig.dateOfForwardedMsg`)
- `refs/exteraless/.../Cells/ChatMessageCell.java:1446` `isPollResultsPreviewEnabled` (gate `ChatsConfig.showResultsBeforeVoting`)
- `refs/nagram/.../MessagesController.java:17635-17712` `pinDialog`/`loadPinnedDialogs` (gate `NekoConfig.unlimitedPinnedDialogs`: skip RPC, local-only)
- `refs/nagram/.../LocaleController.java:2953` `formatShortNumber` (gate `disableNumberRounding`: exact + separators)
- `refs/nagram/.../LocaleController.java:108` formatter `:mm` → `:mm:ss` (gate `showSeconds`)

## Mechanisms (verified in refs — port these, do not reinvent)

1. **Tracking cleaner.** AdGuard `$removeparam` filter rules. Parser: skip `!`/`[` comments and cosmetic `##` rules; `@@` = exception; split pattern/modifiers at the LAST `$` outside `/regex/`; keep only rules with `removeparam` (bare = All params, `=name` literal, `=/re/i` pattern, `=~…` inverted); disqualify non-document content types unless a document type is present, and modifiers `app=,header=,method=,replace=,csp=,redirect=,rewrite=,jsonprune,removeheader=,cookie=,stealth=,to=,from=,client=,ctag=,dnstype=,dnsrewrite=,first-party,specifichide,generichide,elemhide` (and `~`-negated versions of the last four); neutral: `important,third-party,match-case`. URL pattern: `*`/empty = Any; `/re/` = FullRegex; `||host^path` = Host (wildcard `*` in host → `^(?:.+\.)?…$` regex; path glob `*`→`.*`, `^`→`(?:[^A-Za-z0-9._%~-]|$)`); anything else → skip. `$domain=a|~b` include/exclude (host == d or endsWith ".d"), `$denyallow=` adds excludes. Clean: parse scheme/authority/path/query/fragment manually (no URL API — preserves raw encoding); applicable = domain match + url match; any exception with All params → return original; drop params matched by removals and not by exceptions; if nothing dropped and not (hadQuery && kept empty && some All removal) → original; rebuild `scheme://authority/path[?kept][#frag]`. Only http/https. Two gates: onOpen (clean before opening a link), onPaste (clean URLs inside pasted text). Filter source: bundled asset + override downloaded from `https://filters.adtidy.org/extension/ublock/filters/17.txt`, `! TimeUpdated: <iso>` header parsed for the UI date; override stored locally, reset deletes it.
2. **Forward date.** `messageFwdHeader` (TL): `from_id`, `from_name`, `date:int`, `post_author`, `saved_from_name`, `saved_date`. UI: forward header text + `" · " + formatDate(date) + " " + formatTime(date)` when the toggle is on and date != 0.
3. **Poll preview.** UI-only gate (server already sends `pollResults` for public polls): enabled iff toggle && results present && total_voters > 0 && answers non-empty && !closed && (!hide_results_until_close || creator). Per-message force override exists in refs (button) — NOT in scope. Vote = `messages.sendVote(peer, msg_id, options: Vector<bytes>)`; live updates = `updateMessagePoll` (peer optional! match by poll_id when absent) and `updateMessagePollVote`.
4. **Unlimited pins.** When ON: pin/unpin is LOCAL ONLY (no `toggleDialogPin` RPC, no server pinned-dialog fetch); pin order = max(local order)+1; server pin state is ignored for display; local state must survive dialog resyncs. When OFF: current server behavior unchanged. Tradeoff (document in UI hint): local pins do not sync to other devices.
5. **Exact numbers.** oxigram already shows raw counts (no rounding exists — verified). Deliverable: one `formatCount` helper (Intl.NumberFormat, exact, digit grouping) used by every count display + a vitest test pinning that 1234567 never becomes "1.2M". No toggle (nothing to round).
6. **Seconds.** `formatTime` gains `:ss` when the toggle is on (message times, today's list times, read receipts). Rebuild the Intl formatter on toggle; no per-call allocation.

## Global Constraints

- Gates after every task: `npm test` (vitest), `npm run check` (0/0); Rust tasks also `cargo test --lib` with `PATH` prepend `C:\Users\Me\AppData\Local\Temp\w64devkit\w64devkit\bin`, `CMAKE_GENERATOR=Ninja`, `CMAKE_POLICY_VERSION_MINIMUM=3.5` (network test `adding_slot_lifecycle` takes 2–4 min — never kill a running cargo, wait).
- Commits: pathspec ONLY (`git -c user.name="ZCode" -c user.email="zcode@local" commit -m msg -- files`); new files `git add -- path` first. NEVER amend/rebase/reset/add -A/commit -a.
- MAX 1 background agent at a time; agents are general-purpose on the session model (shel/GLM quota-dead). Controller reviews every agent diff before the next dispatch.
- IPC types: Rust is source of truth. After changing exported types run `npm run types` (cargo test regenerates bindings + merge) and update `src/lib/ipc.ts` mirrors + `src/lib/type-equivalence.ts` Eq pairs; `npm run check` must stay 0/0.
- AyuMode invariants untouched: ghost_read/ghost_typing gates, save_deleted upsert preservation (deleted/deleted_at/media_path/stripped/ephemeral), burn preserve-first, clear_cache spares deleted_media, cache budget exempts deleted rows. New MessageRow fields must survive edit-merge and anti-delete upserts exactly like `stripped` does (COALESCE preserve).
- Settings: privacy switches default OFF; wave-D display defaults are pinned per task below. No ads, no telemetry; the ONLY network fetch added is the pinned adtidy filter URL.
- Schema: ONE migration v23 for all wave-D columns (Task 1). `SCHEMA_VERSION` 22 → 23 in `src-tauri/src/store/mod.rs`; migration-rewind test must drop the new objects.
- Logs: append to `tgforrast/worklog.md` ONLY via Write/Edit tools (PS Add-Content corrupts UTF-8).

## Review Focus

1. **Paste cleaning corrupts non-URL text** — multi-URL and mixed text must keep every non-URL character; only matched URL substrings change (Task 2 test).
2. **Poll preview leaks hidden results** — `hide_results_until_close` polls must show NO results to non-creators before close, and previewing must never send a vote (Task 5 gate test).
3. **Local pins vanish on resync** — full AND incremental dialog pages must preserve local pin state while unlimited mode is ON, and no pin RPC may fire (Task 6 store test).
4. **Forward/poll fields clobbered by edit or anti-delete** — `fwd_name`/`fwd_date`/`poll_json` survive edit-merge and deleted-row upserts like `stripped` (Tasks 4/5 store tests + mergeEditedMessage test).
5. **Cleaner mangles innocent URLs** — identity for URLs without tracking params; fragment, port, userinfo, raw percent-encoding preserved; non-http schemes untouched (Task 2 tests).

---

### Task 1: Foundation — settings, schema v23, settings UI (CONTROLLER)

**Files:**
- Modify: `src-tauri/src/settings.rs` (AppSettings + set_value), `src-tauri/src/store/mod.rs` (v23), `src/views/Main.svelte` (toggle union + two new sections), `src/lib/ipc.ts` (AppSettings mirror), `src/lib/type-equivalence.ts` (pairs unchanged if AppSettings pair exists — verify), `src-tauri/bindings/*` + `src/lib/generated-types.ts` (regen)
- Test: `src-tauri/src/store/mod.rs` tests (migration rewind), `src-tauri/src/settings.rs` tests (roundtrip new keys)

**Interfaces:**
- Produces: `AppSettings { …existing…, strip_tracking_on_open: bool, strip_tracking_on_paste: bool, date_of_forwarded_msg: bool, show_results_before_voting: bool, unlimited_pins: bool, show_seconds: bool }` (serde camelCase; TS mirror same names camelCase). Defaults: stripTrackingOnOpen=true, stripTrackingOnPaste=true, dateOfForwardedMsg=true, showResultsBeforeVoting=true, unlimitedPins=false, showSeconds=true. `set_value` accepts both snake_case and camelCase keys like existing arms.
- Produces: schema v23 columns — `messages.fwd_name TEXT NOT NULL DEFAULT ''`, `messages.fwd_date INTEGER NOT NULL DEFAULT 0`, `messages.poll_json TEXT` (NULL), `messages.poll_id INTEGER` (NULL), `dialogs.local_pin_order INTEGER NOT NULL DEFAULT 0`. Partial index `messages_by_poll ON messages(poll_id) WHERE poll_id IS NOT NULL`.
- Produces: Main.svelte sections «Ссылки» (two tracking toggles; filter-management buttons arrive in Task 2) and «Вид и чаты» (dateOfForwardedMsg, showResultsBeforeVoting, showSeconds, unlimitedPins + hint «Пины хранятся только на этом устройстве»). Toggle handler: extend the `togglePrivacy` key union (rename to `toggleSetting` only if the diff stays small; otherwise add a parallel `toggleDisplay` with the same body).

- [ ] Step 1: settings.rs — add six fields + set_value arms; extend the settings roundtrip test with the new keys (assert defaults: four true, unlimitedPins false, showSeconds true).
- [ ] Step 2: store/mod.rs — v23 migration (ALTER TABLE ADD COLUMN ×5 + partial index, IF NOT EXISTS pattern of v19+); bump SCHEMA_VERSION; extend the rewind test to DROP the new columns/index (SQLite: rebuild-table dance already used for earlier columns — follow the existing rewind helper).
- [ ] Step 3: Main.svelte + ipc.ts mirror — sections and toggles wired to api.setSetting; AppSettings TS type gains the six fields.
- [ ] Step 4: `npm run types` (regenerate bindings), verify type-equivalence AppSettings pair still compiles; gates: cargo test --lib, npm run check, npm test.
- [ ] Step 5: commit pathspec `feat: wave-D foundation - six display/privacy settings, schema v23 (forward, poll, local pin columns)`.

### Task 2: Link-tracking cleaner + filter management (AGENT)

**Files:**
- Create: `src/lib/urlCleaner.ts` (parser + cleaner + ParsedUrl port), `src/lib/assets/adguard_url_tracking.txt` (copy from `refs/exteraless/TMessagesProj/src/main/assets/adguard_url_tracking.txt`), `src/lib/urlCleaner.test.ts`
- Modify: `src/lib/ipc.ts` (openLink helper + tracking-settings cache), `src/views/Chat.svelte` (openUrl sites 275/743 → openLink; onpaste text branch), `src/views/InfoPanel.svelte` (openUrl sites → openLink), `src/views/Main.svelte` («Ссылки» section: lastUpdated + Обновить/Сбросить), `src-tauri/Cargo.toml` + `src-tauri/src/lib.rs` (tauri-plugin-http init), `src-tauri/capabilities/*` (http:request permission scoped to `https://filters.adtidy.org/extension/ublock/filters/17.txt`), `package.json` (@tauri-apps/plugin-http)
- Test: `src/lib/urlCleaner.test.ts`

**Interfaces:**
- Consumes: Task 1 settings keys `stripTrackingOnOpen`/`stripTrackingOnPaste`.
- Produces: `parseFilter(text: string): UrlCleanerImpl` with `.clean(url: string): string` and `.ruleCount: number`; `parseTimeUpdated(text: string): string | null` (date part before `T`); `cleanTextUrls(text: string, clean: (url: string) => string): string` (WEB_URL-ish regex `https?://[^\s<>"']+` global, replace each match, keep everything else byte-identical); `getTrackingCleaner(): { clean(url): string } | null` lazy singleton (bundled `?raw` import, override from localStorage key `adguard_url_tracking_override` wins); `setTrackingSettings(prefs: { onOpen: boolean; onPaste: boolean }): void` module cache; `cleanUrlForOpen(url: string): string` in urlCleaner.ts = onOpen && cleaner ? cleaner.clean(url) : url; `updateTrackingFilter(): Promise<{ updated: boolean; date: string | null }>` (plugin-http fetch of the pinned URL, TimeUpdated compare, localStorage write, singleton invalidate) and `resetTrackingFilter(): void`.
- APPLY-POINT NOTE (verified): Chat.svelte has a LOCAL `openLink(url)` function (~line 270) — a t.me router that navigates internally or calls `openUrl(url)` (~line 275). Do NOT rename or replace it and do NOT add an ipc helper named openLink (collision). Wrap the `openUrl` CALLS instead: inside the local openLink router, the context-menu «Открыть ссылку» (~line 743), and InfoPanel's three openUrl sites → `openUrl(cleanUrlForOpen(...))`. Keys.svelte static link stays raw.
- Kotlin→JS port notes: `Regex.containsMatchIn` → `re.test` (unanchored), `Regex.matches` → anchored `^(?:…)$` wrapper or `re.test` with `^…$` built into the pattern; `runCatching{Regex(...)}` → try/catch `new RegExp` (skip invalid rules); Kotlin `RegexOption.IGNORE_CASE` → `i` flag. Do NOT use the WHATWG URL API (it re-encodes); port ParsedUrl's manual split verbatim.

- [ ] Step 1: write failing tests (`urlCleaner.test.ts`): parser keeps `||example.com^$removeparam=utm_source` (literal), `*$removeparam=/^fbclid/i` (pattern), `@@||example.com^$removeparam` (exception All), `||example.com^$removeparam,domain=example.com|~sub.example.com`; parser drops `||x.com^$removeparam,script`, `||x.com^$removeparam,redirect=`, cosmetic `##`, comments. Cleaner: `https://example.com/p?utm_source=a&id=7#frag` → `https://example.com/p?id=7#frag`; exception host keeps params; `$removeparam` (All) on `https://example.com/?utm_source=a` → `https://example.com/` (delimiter stripped); identity for `https://other.org/?utm_source=a` (no rule), `https://example.com/p?id=7` (nothing to drop), `ftp://example.com/?utm_source=a` (scheme), port+userinfo preserved `https://user@example.com:8443/p?utm_source=a` → `https://user@example.com:8443/p`. cleanTextUrls: `see https://example.com/?utm_source=a and https://keep.org/x ok` → only the first URL cleaned, rest byte-identical; text without URLs unchanged. Bundled filter smoke: `parseFilter(bundledText).ruleCount > 500` and `parseTimeUpdated(bundledText)` non-null.
- [ ] Step 2: run `npm test` — expect FAIL (module missing).
- [ ] Step 3: copy the asset; implement urlCleaner.ts (port AdGuardRuleParser + UrlCleaner + ParsedUrl per Mechanisms §1).
- [ ] Step 4: run `npm test` — expect PASS.
- [ ] Step 5: wire apply points — urlCleaner.ts cleanUrlForOpen + setTrackingSettings; Chat.svelte: wrap the openUrl call INSIDE the local openLink router (~275) and the context-menu site (~743) with cleanUrlForOpen; onpaste: when onPaste and clipboard has text/plain, cleanTextUrls; if changed → preventDefault and insert at the textarea selection (draft update), else fall through to existing file paste; InfoPanel openUrl sites → openUrl(cleanUrlForOpen(...)) (Keys.svelte static my.telegram.org link stays raw). Main/Chat call setTrackingSettings wherever prefs load (Chat already loads prefs for saveTtl; Main loads privacy + after toggleSetting).
- [ ] Step 6: filter management — add tauri-plugin-http (Cargo + lib.rs `.plugin(tauri_plugin_http::init())` + capability scope for the ONE URL + npm dep); Main «Ссылки» section shows `parseTimeUpdated` date of the active source, buttons Обновить (updateTrackingFilter → toast «Фильтр обновлён» / «Уже актуален» / error) and Сбросить (resetTrackingFilter → bundled). Singleton invalidation on update/reset.
- [ ] Step 7: gates — npm test, npm run check (0/0), cargo test --lib (plugin init compiles; capability JSON valid).
- [ ] Step 8: commit pathspec `feat: strip link tracking (AdGuard removeparam port) on open/paste + filter update/reset`.

### Task 3: Exact numbers + seconds (CONTROLLER)

**Files:**
- Modify: `src/lib/ipc.ts` (formatCount, setShowSeconds, timeFormat rebuild), `src/views/InfoPanel.svelte` (participants/online/media counts), `src/views/Chat.svelte` (reaction counts, prefs load → setShowSeconds), `src/views/DialogList.svelte` (folder badge counts), `src/views/Main.svelte` (settings load/toggle → setShowSeconds)
- Test: `src/lib/logic.test.ts` (extend)

**Interfaces:**
- Consumes: Task 1 `showSeconds` setting.
- Produces: `formatCount(n: number): string` = `new Intl.NumberFormat("ru-RU").format(n)` (module-level formatter); `setShowSeconds(on: boolean): void` rebuilds `timeFormat` with `second: "2-digit"` when on (hour/minute unchanged); `formatTime` keeps its signature.

- [ ] Step 1: failing tests — `formatCount(1234567)` equals `"1\u00A0234\u00A0567"` (ru NBSP), `formatCount(999)` equals `"999"`, `formatCount(0)` equals `"0"`; seconds: `setShowSeconds(true); formatTime(1750000000)` matches `/\d{2}:\d{2}:\d{2}/`, `setShowSeconds(false)` matches `/\d{2}:\d{2}$/` and NOT `/\d{2}:\d{2}:\d{2}/` (restore true after).
- [ ] Step 2: run npm test — FAIL.
- [ ] Step 3: implement formatCount + setShowSeconds; replace raw count interpolations with formatCount at the listed sites (participants, online, media tab counts, reaction counts, folder badges); wire setShowSeconds at Main settings load + toggle and Chat prefs load.
- [ ] Step 4: gates npm test + npm run check; commit `feat: exact grouped counts everywhere + seconds in timestamps (showSeconds)`.

### Task 4: Forward header + date (AGENT)

**Files:**
- Modify: `src-tauri/src/chats.rs` (message_row extraction), `src-tauri/src/store/chats.rs` (MessageRow fields + upsert COALESCE preserve + load), `src/lib/ipc.ts` (Message mirror + mergeEditedMessage), `src/views/Chat.svelte` (forward header render), `src/lib/logic.test.ts`
- Test: `src-tauri/src/store/chats.rs` tests (roundtrip + edit/delete preservation), `src/lib/logic.test.ts` (merge preserves fwd)

**Interfaces:**
- Consumes: Task 1 columns `fwd_name`/`fwd_date`, setting `dateOfForwardedMsg`.
- Produces: `MessageRow.fwd_name: String` (#[serde(default)], "" = not forwarded), `MessageRow.fwd_date: i64` (#[serde(default)]). TS `Message.fwdName?: string; fwdDate?: number` (ts optional=nullable like stripped). Extraction in `message_row`: `message.forward_header()` → `MessageFwdHeader::Header(h)` → name = `h.from_name` || `h.post_author` || `h.saved_from_name` || "" (when only `from_id` is present, leave "" — UI shows the generic header; do NOT add a session lookup to the pure message_row), date = `h.date`. Upsert: `fwd_name = COALESCE(NULLIF(excluded.fwd_name,''), messages.fwd_name)`, `fwd_date = CASE WHEN excluded.fwd_date=0 THEN messages.fwd_date ELSE excluded.fwd_date END` (edit events carry no fwd header — preserve, same principle as stripped). Load: both columns. mergeEditedMessage: `fwdName: old.fwdName ?? fresh.fwdName`, `fwdDate: old.fwdDate || fresh.fwdDate`.
- UI: when `message.fwdName || message.fwdDate` render a header line above the text: «Переслано от {fwdName}» (or «Переслано» when name empty; channel post_author already folded into fwdName) + when `dateOfForwardedMsg && fwdDate` append ` · {formatDay(fwdDate)} {formatTime(fwdDate)}` (reuse existing day/time helpers; today → formatDay returns the time-only variant already used elsewhere — follow formatListDate's today logic). Chat reads the toggle from its prefs load (like saveTtl).

- [ ] Step 1: failing store test `forward_fields_survive_edit_and_delete`: save row with fwd_name="Ann", fwd_date=1700000000; re-save same id with fwd_name="", fwd_date=0, edited text → assert preserved; mark deleted + re-save live network row → still preserved. Failing vitest: mergeEditedMessage keeps old fwdName/fwdDate when fresh lacks them.
- [ ] Step 2: run gates — FAIL.
- [ ] Step 3: implement extraction + storage + mirror + merge + UI header.
- [ ] Step 4: gates — cargo test --lib, npm test, npm run check (regen bindings via npm run types FIRST if MessageRow export changed).
- [ ] Step 5: commit `feat: forward header with original date (dateOfForwardedMsg), preserved across edits/anti-delete`.

### Task 5: Polls + results before voting (AGENT)

**Files:**
- Modify: `src-tauri/src/media.rs` (poll describe stays kind "poll"), `src-tauri/src/chats.rs` (message_row poll extraction), `src-tauri/src/store/chats.rs` (MessageRow.poll + poll_id, upsert/load), `src-tauri/src/updates.rs` (raw_event updateMessagePoll/updateMessagePollVote arms + CacheOp::PollUpdate + UiEvent), `src-tauri/src/actions.rs` (send_vote), `src-tauri/src/commands.rs` (send_vote wrapper), `src/lib/ipc.ts` (PollData/PollAnswer types, Message.poll, api.sendVote, UiEvent poll arm, mergeEditedMessage), `src/views/Chat.svelte` (poll block + vote + preview gate), `src/lib/logic.test.ts` (gate pure function)
- Create: `src/lib/poll.ts` (pure preview gate + percent helpers) + tests in logic.test.ts
- Test: store roundtrip/preservation, gate vitest, vote command compile+unit where possible

**Interfaces:**
- Consumes: Task 1 columns `poll_json`/`poll_id` + index, setting `showResultsBeforeVoting`.
- Produces (Rust, serde camelCase, ts export): `PollData { poll_id: i64, question: String, answers: Vec<PollAnswer>, total_voters: i32, closed: bool, public_voters: bool, multiple_choice: bool, quiz: bool, hide_results_until_close: bool, creator: bool, has_results: bool, solution: String }`, `PollAnswer { text: String, option: String /* base64 */, voters: i32, chosen: bool, correct: bool }`. `MessageRow.poll: Option<PollData>` (#[serde(default)], ts optional=nullable), stored as `poll_json` TEXT + `poll_id` column for update matching. Extraction: `Media::Poll(mp)` → poll fields from `mp.poll` (TL `Poll`), results from `mp.results` (`PollResults`: results vec → per-answer voters/chosen/correct matched by option bytes; total_voters; solution text). `has_results` = results.results present && non-empty. question/answer text = TextWithEntities.text (plain).
- Produces: `send_vote(tg, peer_id, msg_id, options: Vec<String> /* base64 */)` → raw `tl::functions::messages::SendVote` (decode options to bytes) → response `Updates`/`Combined` → feed each inner update through the SAME raw_event path the run loop uses (expose a pub(crate) helper in updates.rs if needed) so results land in DB + UI exactly like a server push; TooLong → Ok(()) + warn (vote happened; results arrive via stream — mirror forward's F16 pattern). Command `send_vote` async wrapper like burn_ephemeral.
- Produces: raw_event arms — `Update::MessagePoll(u)`: peer = u.peer → dialog_id, ELSE lookup `SELECT peer_id, id FROM messages WHERE poll_id = ?1` (index from Task 1); rebuild PollData from u.poll (when present) + u.results → CacheOp::PollUpdate { peer_id, id, poll_json, poll_id } + UiEvent::Edited-like refresh (reuse the existing message-refresh event the edited arm emits; do NOT invent a new event type if Edited carries the full row — re-fetch the row from DB after the op and emit it). `Update::MessagePollVote`: same matching by poll_id+peer, update chosen flags/voters via the same op.
- Produces (TS): `pollPreviewVisible(poll: PollData, showResultsBeforeVoting: boolean): boolean` in src/lib/poll.ts = `showResultsBeforeVoting && poll.hasResults && poll.totalVoters > 0 && poll.answers.length > 0 && !poll.closed && (!poll.hideResultsUntilClose || poll.creator)` — covers the PRE-VOTE preview only; closed/voted polls show results through the normal path. `answerPercent(poll, answer)` = totalVoters>0 ? round(voters/totalVoters*100) : 0. mergeEditedMessage gains `poll: fresh.poll ?? old.poll` (a poll-update refresh carries the fresh payload; a plain edit must not drop it). Upsert: `poll_json = COALESCE(excluded.poll_json, messages.poll_json)`, `poll_id = COALESCE(excluded.poll_id, messages.poll_id)`.
- UI: kind "poll" renders question + answer rows; before vote: buttons (click → api.sendVote with the option; multiple_choice → checkbox selection + «Проголосовать» button); results visible when `voted (any answer.chosen) || closed || pollPreviewVisible(...)` → bar + percent + voters count (formatCount); quiz: correct answer marked + solution text when results visible; «Результаты скрыты до закрытия» hint when hideResultsUntilClose && !creator && !closed. Preview NEVER sends a vote. Anonymous polls (public_voters=false) show counts only, no voter avatars (avatars out of scope).

- [ ] Step 1: failing tests — store `poll_payload_survives_edit_and_delete` (poll_json preserved when a later network row has no poll, deleted-row upsert keeps it); vitest gate: hideResultsUntilClose non-creator → false even with results; creator → true; closed → false (preview path); totalVoters 0 → false; toggle off → false; toggle on + public results → true. answerPercent: 3/12 → 25, 0 voters → 0.
- [ ] Step 2: gates — FAIL.
- [ ] Step 3: backend extraction + storage + send_vote + update arms (regen bindings: npm run types).
- [ ] Step 4: frontend types + poll.ts + Chat.svelte poll block + vote wiring.
- [ ] Step 5: gates — cargo test --lib, npm test, npm run check 0/0.
- [ ] Step 6: commit `feat: poll rendering + voting + results-before-voting preview (showResultsBeforeVoting), live poll updates`.

### Task 6: Unlimited local pins (CONTROLLER — sync-sensitive)

**Files:**
- Modify: `src-tauri/src/actions.rs` (pin_dialog local branch), `src-tauri/src/store/chats.rs` (DialogRow.local_pin_order, local pin helpers, save_dialogs preservation), `src-tauri/src/updates.rs` (local pin UI refresh path if needed), `src/lib/ipc.ts` (Dialog mirror), `src/views/Main.svelte`/`DialogList.svelte` (pinned block order when unlimited ON)
- Test: store tests (local pin survives full+incremental resync; order max+1; OFF mode unchanged)

**Interfaces:**
- Consumes: Task 1 `unlimitedPins` setting + `dialogs.local_pin_order` column.
- Produces: `set_local_pin(conn, peer_id, pinned) -> rusqlite::Result<()>` (pin: order = COALESCE(MAX(local_pin_order),0)+1 among pinned rows; unpin: pinned=0, order=0). `pin_dialog`: when settings.unlimited_pins → resolve peer NOT needed (no RPC): with_db set_local_pin + refresh the dialog list through the existing post-pin UI path (investigate how the server-pin update currently reaches the UI — raw_event DialogPinned arm or list reload — and reuse it; emit the same UiEvent so Main/DialogList refresh). When OFF → existing RPC path untouched.
- Produces: save_dialogs when unlimited_pins ON: BEFORE any page collect `(peer_id, pinned, local_pin_order)` of locally pinned rows; AFTER all pages re-apply local state (ghost_read preservation pattern): rows with local order>0 keep pinned=1+order; ALL other rows get pinned=0 (server pin state ignored while ON — pins are purely local). When OFF: server state applies as today, local_pin_order left alone.
- Produces: `DialogRow.local_pin_order: i32` + TS `Dialog.localPinOrder?: number`. DialogList pinned block: when unlimitedPins ON sort pinned by localPinOrder DESC (newest first) before the existing lift logic; OFF → current behavior.

- [ ] Step 1: failing store tests — `local_pins_survive_resync`: set_local_pin(1,true), set_local_pin(2,true) (order 2>1); save_dialogs full page with server pinned=false for both, unlimited ON → both still pinned, orders intact; incremental page (start>0) same; unlimited OFF → server state wins. `local_pin_order_increments`: third pin gets max+1; unpin clears.
- [ ] Step 2: cargo test --lib — FAIL.
- [ ] Step 3: implement helpers + pin_dialog branch + save_dialogs preservation + row field + UI order.
- [ ] Step 4: gates — cargo test --lib, npm run check, npm test (regen bindings if DialogRow export changed).
- [ ] Step 5: commit `feat: unlimited local pins (unlimitedPins) - no RPC, resync-preserving, newest-first order`.

### Task 7: Whole-wave review + final gates (REVIEW AGENT, general-purpose, session model)

- [ ] Read-only review of the wave-D commit range: mechanisms vs refs (parser fidelity, poll gate, pin preservation), AyuMode invariants untouched, ts-rs guard honest, capability scope is the ONE URL, no vote sent by preview, paste cleaning byte-fidelity.
- [ ] Reviewer personally runs all gates (cargo test --lib with the env above, npm run check, npm test) and reports verdict SHIP / SHIP-WITH-FIXES / BLOCK with file:line evidence.
- [ ] Controller fixes mandatory findings, re-gates, updates worklog + memory, copies this plan into `oxigram/docs/superpowers/plans/`, final report to user.

## Dispatch order (max 1 bg agent; controller tasks interleaved)

1. Task 1 controller → commit.
2. Task 2 agent (bg) → controller diff review → gates.
3. Task 3 controller → commit.
4. Tasks 4+5 ONE agent (bg, sequential commits; shared extraction files) → controller diff review → gates.
5. Task 6 controller → commit.
6. Task 7 review agent (bg) → fixes → final report.