# project_alpha — Agent Guide

Irreducible judgment only. Mechanical invariants (IPC command registration, `ts-rs` mirror `Eq` guards, `AppSettings` exhaustive defaults, contrast tokens, reduced-motion, WebView2 glass/keyframe budgets, dialog `Escape`/`aria-modal`, `overlay.ts` selector parity) are enforced by `npm run check`, `npm test`, and `cargo test --lib`.

## Product & Privacy Contract
- **Privacy is opt-in and Rust-enforced**: Ghost Mode (`ghostRead`/`ghostTyping`/`ghostOnline`), anti-delete (`saveDeleted`), TTL preservation (`saveTtl`), and `noforwards` copy-resend must default OFF and be gated in Rust, never UI-only. Corrupt `settings.json` fails closed (`network_allowed() == false`).
- **Anti-delete retention is sacred**: Never cap, TTL-expire, or auto-evict `deleted=1` rows or `deleted_media/` during RAM or cache sweeps.
- **Multi-account slot isolation**: Every cache path, event sink, and privacy override is scoped by validated slot ID (reject `..`, `/`, `\`, empty).

## Cross-Layer & UI Conventions
- **IPC source of truth**: Rust (`#[derive(TS)]`) owns IPC types. After changing Rust IPC structs, run `npm run types` (from `project_alpha/`; `cargo` must run with `src-tauri` cwd so `TS_RS_LARGE_INT=number` applies) and mirror in `src/lib/ipc.ts` + `src/lib/type-equivalence.ts`.
- **Overlay keyboard stack**: Any new modal or popover must register its root selector in `src/lib/overlay.ts` (`LAYERS`, `FOREIGN`, `MODALS`, `OVERLAY_ABOVE_DRAWER`, `LAYER_ABOVE_COMPACT_SEARCH`, `LAYER_ABOVE_BIRTHDAYS`) and check `overlayAboveDrawerOpen(self)` on `Escape` so keys peel one layer at a time without leaking into `Chat`.
- **Theme & motion**: Use existing CSS variables from `src/app.css` (Layer-1 hex tokens are contrast-pinned by `themeSurfaces.test.ts`; `.chat` owns `--chat-bg`). Honor `@media (prefers-reduced-motion: reduce)`.
- **Windows test runner**: Run `npm test` (Vitest 5) from PowerShell, not Git Bash/MSYS (MSYS drive-letter casing breaks Vitest worker threads on Windows).

## Manual Release Verification
- Real multi-account MTProto flows (QR cross-DC adoption, trailing-edge ghost online across 2 accounts, live TTL burn, stripped thumbnail decoding, proxy reconnect) cannot run in CI — verify manually on real accounts before tagging a release.

## Git Discipline
- Commit with explicit pathspecs (`git add -- <files>`). Never `git add -A`, amend, rebase, or reset.
