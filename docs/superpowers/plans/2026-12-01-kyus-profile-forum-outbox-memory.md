# Profile migration, forum tools, durable sending and memory measurements

Work from the current unpublished kyus checkout. Use isolated test profiles. Keep migration and benchmark fixtures separate from existing Telegram sessions.

- [x] Detect the old legacy kyus profile path during Windows startup, stage and verify a copy, and leave the old profile available. Import disjoint account slots while preserving existing kyus data and checking the Telegram API configuration. The Windows tests exercise data left in WAL, locked source files, conflicting slots and recovery after interruption.
- [x] Add topic-scoped search and server pins. Default search to the open topic, provide whole-forum scope, route results to their topic, and preserve the reading anchor when following a pin. Cover General and stale replies from another topic or account. Local pins remain available in the whole-chat view.
- [x] Persist chat text, Markdown, files, albums and voice recordings per account with stable Telegram random IDs. Commit all selected attachment groups before attempting delivery. Replay transient failures, expose state and allow cancellation of queued work. Tests cover restart, a lost acknowledgement, interrupted uploads, attachment rollback and ordering for messages to General.
- [x] Measure cold and warm runs in release WebView2. Loading 5,000 instead of 50 messages added 3.88–7.78 MiB of JS heap. Sampled rows were released after switching chats. The GPU process dominated Private Bytes, including after album viewing. Keep the existing history policy. [Benchmark report](2026-12-02-kyus-webview2-baseline.md)
- [x] Run frontend and Rust checks. The frontend built successfully and passed 44 targeted tests. Of 1,181 tests in the latest full run, 1,180 passed. One network settings test still expects the old archive-download switch label. Svelte reported zero errors and three warnings in settings and the hidden-account dialog. The Rust workspace passed 690 tests and skipped one network-dependent test.

## Windows startup check

An isolated release Tauri executable ran against synthetic legacy and destination profiles with separate application identifiers. Startup imported exactly one account with uncheckpointed WAL data, found the media at its relocated path, and reported the destination account and settings conflicts. SHA-256 checks confirmed that both old profile trees and the existing destination slot were unchanged. Invalid synthetic settings stopped startup before Telegram connected. The Windows installer and live Telegram delivery require separate verification.
