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

## Wave D — reference features

- [ ] **Tracking on paste**: paste `https://site.com/?utm_source=x&id=7`
      into the composer → the utm param is gone, `id=7` and the surrounding
      text (including a trailing comma) stay byte-identical; toggle off →
      raw paste.
- [ ] **Tracking on open**: click a link with `fbclid` → the browser opens
      the cleaned URL; a link without tracking params opens unchanged.
- [ ] **Filter management**: «Обновить» downloads the AdGuard list (date
      changes or «Уже актуален»), «Сбросить» restores the bundled one;
      the cleaned-URL behaviour follows the active source.
- [ ] **Forward date**: forward a message → the header shows the original
      sender and «· дата время»; the toggle hides the date part; an edit
      of the forwarded message keeps the header.
- [ ] **Polls**: vote single-choice (immediate) and multiple-choice
      (selection + button); results bars/percents update live when another
      device votes; a public poll shows results BEFORE voting with the
      toggle on; a hide-results poll shows the hint to non-creators and NO
      counts before close; a quiz marks the correct answer + solution
      after voting; previewing never casts a vote.
- [ ] **Unlimited pins**: enable the mode, pin 6+ chats → no server error;
      restart the app and reconnect → the pinned block survives, newest
      first; pinning works in airplane mode (no RPC); unpin clears;
      disabling the mode restores the server pin state on the next resync.
- [ ] **Exact numbers**: a channel with >100k subscribers shows the exact
      grouped count (never «1,2 млн»); reaction counts and folder badges
      stay exact.
- [ ] **Seconds**: message times, today's list times and read receipts
      show :ss with the toggle on, and lose it immediately when toggled off.