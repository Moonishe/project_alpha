# Live-test checklist

Unit gates (`cargo test --lib`, `npm run check`, `npm test`) cover logic and
storage, but the flows below need a real Telegram account (usually two) and
cannot be exercised in CI. Run them before tagging a release.

## Login / connection

- [ ] **QR cross-DC login**: export → scan from the phone → the pending slot
      is adopted (renamed to the user id) → updates flow, tray counts appear.
- [ ] **Long-offline catch-up**: start with the network down (cached identity
      serves the UI), restore the network → the supervisor rebuilds the
      connection and `catch_up` delivers the missed updates.
- [ ] **Supervisor recovery**: kill the connection mid-session (proxy off/on,
      sleep/resume) → backoff rebuild chain recovers without UI freezes;
      a revoked session ends at the login screen instead of retry churn.
- [ ] **Proxy reconnect**: set a dead proxy → the UI stays responsive
      (reconnects run outside the manager lock); restore a working proxy →
      every account reconnects; accounts mid-login are skipped, not orphaned.

## AyuMode privacy

- [ ] **Ghost online, multi-account**: send from account A, then immediately
      from account B → BOTH accounts go offline ~1s after their own send
      (per-account pending flags; B must not coalesce into A's packet).
- [ ] **Ghost online, trailing edge**: send a second message inside the 1s
      RPC window of the first offline packet → a fresh packet is scheduled
      (the flag clears before the invoke, not after).
- [ ] **Ghost read / typing exceptions**: read with ghost on → no receipt
      reaches the other side; per-chat exceptions still send; the ghost_read
      marker survives full AND incremental dialog resyncs.
- [ ] **Spy receipts / last seen**: the other side reads your messages →
      the chat header shows the receipt time; their status changes → the
      info panel shows a sane "last seen" (never 01.01.1970).

## Anti-delete / TTL

- [ ] **Burn, local-cache branch (M3 regression)**: with `save_ttl` on, burn
      an incoming TTL media message whose file/thumbnail is already cached
      (airplane mode to force the local branch) → Confirm → the preserved
      file OPENS from the chat row (`media_path` was written).
- [ ] **Burn, network branch**: nothing cached → best-effort download before
      destroy; a preservation failure aborts the burn with
      `MEDIA_PRESERVATION_FAILED` (nothing is destroyed).
- [ ] **Burn, outgoing**: own TTL message is revoked; incoming channel posts
      refuse manual burn (`MEDIA_NOT_BURNABLE`).
- [ ] **Anti-delete media**: the other side deletes a media message while
      its file is cached → the row keeps the chip AND the preserved media
      opens; `clear_cache` never touches `deleted_media/`.

## Rendering / performance

- [ ] **Stripped previews**: a chat with stripped (v1) thumbnails shows
      placeholder images, not broken icons (SPLICE decoder).
- [ ] **Picture coalescing under load**: open a photo-heavy chat → one
      round-trip per 50ms window per (account, peer); switching accounts
      mid-window never serves the wrong account's pictures.
- [ ] **Edit history**: edit a message from another device → the revisions
      overlay shows intermediate versions even when edits land in one
      30ms batch; the anti-delete chip survives edits.