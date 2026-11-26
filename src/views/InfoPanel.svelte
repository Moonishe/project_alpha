<script lang="ts">
  import { tick } from "svelte";
  import { cleanUrlForOpen } from "../lib/urlCleaner";
  import {
    accountJobIsCurrent,
    api,
    describeError,
    formatDay,
    formatCount,
    formatFileSize,
    messageFileUrl,
    messageImageUrl,
    presenceText,
    startAccountJob,
    type LastSeen,
    type Message,
    type PeerInfo,
    type Presence,
    type SharedKind,
  } from "../lib/ipc";
  import type { ScamRegistryMatch, TelegramPeerWarnings } from "../lib/generated-types";
  import {
    assessWebLink,
    describeLinkReasons,
    extractUrlsFromTextAndEntities,
    openCheckedLink,
    type LinkDecision,
    type LinkOpenRequest,
  } from "../lib/linkGuard";
  import { settings } from "../lib/settings.svelte";
  import { getLookerHistory, formatLookerStatus } from "../lib/theLooker.svelte";
  import Avatar from "../lib/Avatar.svelte";
  import Icon from "../lib/Icon.svelte";
  import Progress from "../lib/Progress.svelte";
  import MessageImage from "../lib/MessageImage.svelte";
  import { createPillSpring, squish } from "../lib/liquidGlass";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "../lib/overlay";

  const AVATAR_TINTS = ["#e17076", "#7bc862", "#e5ca77", "#65aadd", "#a695e7", "#ee7aae", "#6ec9cb"];

  let {
    peerId,
    slot,
    profile = false,
    docked = false,
    now = Math.floor(Date.now() / 1000),
    onclose,
    onmuted,
    onopenchat,
  }: {
    peerId: number;
    /** Account captured by Main when this panel was mounted. */
    slot: string;
    /** Show the own account as a profile rather than as "Saved Messages". */
    profile?: boolean;
    /** A fixed column beside the chat (wide windows) instead of an overlay. */
    docked?: boolean;
    /** Main's ticking clock, so "last seen" does not freeze while open. */
    now?: number;
    onclose: () => void;
    /** Notifications for the chat were switched on or off here. */
    onmuted?: (muted: boolean) => void;
    onopenchat?: (target: { id: number }) => void;
  } = $props();

  // Props can outlive an async continuation by one microtask; this immutable
  // copy is the account every RPC from this mounted panel must keep using.
  // svelte-ignore state_referenced_locally
  const accountSlot = slot;

  type Page = { items: Message[]; done: boolean; loading: boolean; error: string };
  const EMPTY: Page = { items: [], done: false, loading: false, error: "" };
  const TAB_LABELS: Record<SharedKind, string> = {
    media: "Медиа",
    file: "Файлы",
    link: "Ссылки",
    voice: "Голосовые",
    audio: "Музыка",
  };
  const TAB_ORDER: SharedKind[] = ["media", "file", "link", "voice", "audio"];
  const MONTHS = [
    "января", "февраля", "марта", "апреля", "мая", "июня",
    "июля", "августа", "сентября", "октября", "ноября", "декабря",
  ];

  let info = $state<PeerInfo | null>(null);
  /** AyuMode last-seen: the last recorded online status of this peer. */
  let seen = $state<LastSeen | null>(null);
  let error = $state("");
  let active = $state<SharedKind | null>(null);
  let pages = $state.raw<Partial<Record<SharedKind, Page>>>({});
  let saved = $state.raw<Record<number, string>>({});
  let panelEl = $state<HTMLElement>();
  let overlayOpened = false;
  let overlayReturn: HTMLElement | null = null;

  function videoLifecycle(node: HTMLVideoElement) {
    return {
      destroy() {
        node.pause();
        node.removeAttribute("src");
        node.load();
      },
    };
  }

  $effect(() => {
    if (!docked && panelEl && !overlayOpened) {
      overlayOpened = true;
      overlayReturn = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      void tick().then(() => {
        if (!docked && panelEl && !panelEl.contains(document.activeElement)) {
          panelEl.focus();
        }
      });
    } else if (docked && overlayOpened) {
      overlayOpened = false;
      overlayReturn = null;
    }
    return () => {
      if (overlayOpened) {
        overlayOpened = false;
        const ret = overlayReturn;
        overlayReturn = null;
        if (ret?.isConnected) void tick().then(() => ret.focus());
      }
    };
  });
  let copied = $state(false);
  let copiedTimer: ReturnType<typeof setTimeout> | null = null;
  let muteError = $state("");
  let muteBusy = $state(false);
  let infoRetry = $state(0);
  let visibilityVersion = $state(0);
  let viewer = $state<Message | null>(null);
  let scamMatch = $state<ScamRegistryMatch | null>(null);
  type PendingLinkConfirm = {
    decision: Extract<LinkDecision, { kind: "confirm" }>;
    resolve: (allow: boolean) => void;
  };
  let pendingLinkConfirm = $state.raw<PendingLinkConfirm | null>(null);
  let activeLinkConfirm: PendingLinkConfirm | null = null;
  let linkConfirmBoxEl = $state<HTMLDivElement>();
  let linkConfirmCancelBtn = $state<HTMLButtonElement>();
  let linkConfirmOpened = false;
  let linkConfirmReturn: HTMLElement | null = null;
  let linkOpenSeq = 0;
  let sentinel = $state<HTMLElement>();
  let tabsEl = $state<HTMLElement>();
  let pillEl = $state<HTMLElement>();
  let pillSpring: ReturnType<typeof createPillSpring> | null = null;
  let lastPillActive: SharedKind | null = null;
  let programmaticScrollUntil = 0;
  let scrollSyncTimer: ReturnType<typeof setTimeout> | null = null;
  let scrollEndCleanup: (() => void) | null = null;

  function clearProgrammaticScrollSync() {
    if (scrollSyncTimer !== null) {
      clearTimeout(scrollSyncTimer);
      scrollSyncTimer = null;
    }
    if (scrollEndCleanup) {
      scrollEndCleanup();
      scrollEndCleanup = null;
    }
  }

  function scrollTabIntoView(button: HTMLElement) {
    clearProgrammaticScrollSync();
    const strip = tabsEl;
    programmaticScrollUntil = performance.now() + 360;
    button.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
    if (!strip) return;

    const finish = () => {
      clearProgrammaticScrollSync();
      programmaticScrollUntil = 0;
      pillSpring?.sync(
        active ? strip.querySelector<HTMLElement>('[role="tab"].on') : null,
        true,
      );
    };

    const onScrollEnd = () => finish();
    strip.addEventListener("scrollend", onScrollEnd, { once: true });
    scrollEndCleanup = () => strip.removeEventListener("scrollend", onScrollEnd);
    scrollSyncTimer = setTimeout(finish, 380);
  }
  /** Bumped when the peer changes or unmounts so stale responses are ignored. */
  let generation = 0;

  function resolvePendingLinkConfirm(allow: boolean) {
    const currentConfirm = activeLinkConfirm;
    if (!currentConfirm) return;
    activeLinkConfirm = null;
    pendingLinkConfirm = null;
    currentConfirm.resolve(allow);
  }

  $effect(() => {
    const id = peerId;
    void slot;
    void infoRetry;
    const gen = ++generation;
    let current = true;
    info = null;
    seen = null;
    scamMatch = null;
    error = "";
    active = null;
    allowMore = false;
    pages = {};
    saved = {};
    viewer = null;
    muteError = "";
    muteBusy = false;
    linkOpenSeq += 1;
    linkConfirmReturn = null;
    resolvePendingLinkConfirm(false);
    api.peerInfo(id, accountSlot).then(
      (result) => {
        if (!current || gen !== generation) return;
        info = result;
      },
      (err) => {
        if (current && gen === generation) error = describeError(err);
      },
    );

    // Last-seen is supplementary: do not add it to the dock's critical path.
    // The request starts only while visible, at browser idle when available.
    let requested = false;
    let idleHandle: number | null = null;
    let fallbackHandle: ReturnType<typeof setTimeout> | null = null;
    const loadSeen = () => {
      idleHandle = null;
      fallbackHandle = null;
      if (!current || requested || document.visibilityState !== "visible") return;
      requested = true;
      api.contactLastSeen(id, accountSlot).then(
        (result) => {
          if (current && gen === generation) seen = result;
        },
        () => {},
      );
    };
    const scheduleSeen = () => {
      if (!current || requested || document.visibilityState !== "visible") return;
      if (idleHandle !== null || fallbackHandle !== null) return;
      if (typeof window.requestIdleCallback === "function") {
        idleHandle = window.requestIdleCallback(loadSeen, { timeout: 1000 });
      } else {
        fallbackHandle = setTimeout(loadSeen, 0);
      }
    };
    scheduleSeen();
    document.addEventListener("visibilitychange", scheduleSeen);
    return () => {
      current = false;
      if (generation === gen) generation++;
      linkOpenSeq += 1;
      linkConfirmReturn = null;
      resolvePendingLinkConfirm(false);
      document.removeEventListener("visibilitychange", scheduleSeen);
      if (idleHandle !== null && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleHandle);
      }
      if (fallbackHandle !== null) clearTimeout(fallbackHandle);
    };
  });

  $effect(() => {
    const id = peerId;
    const currentSlot = slot;
    const enabled = settings.scamRegistryEnabled;
    scamMatch = null;
    if (!enabled) return;
    let current = true;
    const gen = generation;
    const job = startAccountJob(currentSlot);
    api.scamRegistryLookup(String(id)).then(
      (match) => {
        if (
          !current ||
          gen !== generation ||
          id !== peerId ||
          currentSlot !== slot ||
          !accountJobIsCurrent(job)
        ) {
          return;
        }
        scamMatch = match ?? null;
      },
      () => {
        if (
          current &&
          gen === generation &&
          id === peerId &&
          currentSlot === slot &&
          accountJobIsCurrent(job)
        ) {
          scamMatch = null;
        }
      },
    );
    return () => {
      current = false;
    };
  });

  const title = $derived(
    !info
      ? ""
      : info.kind === "saved" && !profile
        ? "Избранное"
        : info.title || "Без названия",
  );

  function plural(n: number, one: string, few: string, many: string): string {
    const tens = n % 100;
    const ones = n % 10;
    if (tens >= 11 && tens <= 14) return many;
    if (ones === 1) return one;
    if (ones >= 2 && ones <= 4) return few;
    return many;
  }

  const subtitle = $derived.by(() => {
    if (!info) return "";
    if (profile) return "Мой профиль";
    if (info.kind === "user") return "Личный чат";
    if (info.kind === "saved") return "Избранное";
    if (info.members == null) return info.kind === "channel" ? "Канал" : "Группа";
    const n = info.members;
    const fmt = formatCount(n);
    if (info.kind === "channel") return `${fmt} ${plural(n, "подписчик", "подписчика", "подписчиков")}`;
    const text = `${fmt} ${plural(n, "участник", "участника", "участников")}`;
    return info.online ? `${text}, ${formatCount(info.online)} в сети` : text;
  });

  const isGroupLike = $derived(info?.kind === "group" || info?.kind === "channel");
  const canMute = $derived(!!info && !profile && info.kind !== "saved");
  const shareLink = $derived(
    info?.username ? `https://t.me/${info.username}` : (info?.inviteLink ?? null),
  );
  const telegramWarnings = $derived(info?.telegramWarnings ?? null);

  function birthdayText(value: string): string {
    const [day, month, year] = value.split(".");
    const name = MONTHS[Number(month) - 1];
    if (!name) return value;
    return year ? `${Number(day)} ${name} ${year}` : `${Number(day)} ${name}`;
  }

  const tabs = $derived.by(() => {
    if (!info) return [];
    const counts: Record<SharedKind, number> = { media: 0, file: 0, link: 0, voice: 0, audio: 0 };
    for (const { kind, count } of info.media) {
      if (kind === "photo" || kind === "video" || kind === "gif") counts.media += count;
      else counts[kind] += count;
    }
    return TAB_ORDER.filter((kind) => counts[kind] > 0).map((kind) => ({
      kind,
      label: TAB_LABELS[kind],
      count: counts[kind],
    }));
  });

  // Shared media is fetched only after an explicit tab selection. The tab
  // strip itself comes from the profile summary and costs no media request.
  function select(kind: SharedKind) {
    active = kind;
    allowMore = false;
    if (!pages[kind]) void loadMore(kind);
  }

  /** Bound the media grid so a huge channel cannot mount thousands of cells.
   * Only the media grid is capped (it mounts a MessageImage per cell); the
   * link/file/voice/audio lists stay unbounded. When the cap is hit an explicit
   * "load more" button continues, so older items stay reachable. */
  const MEDIA_GRID_CAP = 1000;
  let allowMore = $state(false);

  async function loadMore(kind: SharedKind) {
    if (document.visibilityState !== "visible") return;
    const page = pages[kind] ?? EMPTY;
    if (page.loading || page.done) return;
    if (kind === "media" && !allowMore && page.items.length >= MEDIA_GRID_CAP) return;
    const gen = generation;
    const id = peerId;
    pages = { ...pages, [kind]: { ...page, loading: true, error: "" } };
    const last = page.items.length ? page.items[page.items.length - 1].id : null;
    try {
      const batch = await api.sharedMedia(id, kind, last, 60, accountSlot);
      if (gen !== generation || id !== peerId) return;
      const old = pages[kind] ?? EMPTY;
      pages = {
        ...pages,
        [kind]: { items: [...old.items, ...batch], done: batch.length === 0, loading: false, error: "" },
      };
    } catch (err) {
      if (gen !== generation || id !== peerId) return;
      const old = pages[kind] ?? EMPTY;
      pages = { ...pages, [kind]: { ...old, loading: false, done: false, error: describeError(err) } };
    }
  }

  function retryPage(kind: SharedKind) {
    const page = pages[kind] ?? EMPTY;
    if (page.loading) return;
    pages = { ...pages, [kind]: { ...page, done: false, error: "" } };
    void loadMore(kind);
  }

  const current = $derived(active ? (pages[active] ?? EMPTY) : EMPTY);

  // Infinite scroll: re-armed after every page so a still-visible sentinel loads on.
  $effect(() => {
    const kind = active;
    void current.items.length;
    void visibilityVersion;
    if (!sentinel || !kind || document.visibilityState !== "visible" || current.error) return;
    const observer = new IntersectionObserver(
      (entries) => entries.some((entry) => entry.isIntersecting) && void loadMore(kind),
      { rootMargin: "300px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  });

  function onvisibilitychange() {
    if (document.visibilityState !== "visible") return;
    visibilityVersion += 1;
    if (active && !pages[active]) void loadMore(active);
  }

  async function toggleMute() {
    if (!info || muteBusy) return;
    const id = peerId;
    const gen = generation;
    const next = !info.muted;
    muteBusy = true;
    muteError = "";
    info = { ...info, muted: next };
    try {
      await api.setMuted(id, next, accountSlot);
      if (gen !== generation || id !== peerId) return;
      onmuted?.(next);
    } catch (err) {
      if (gen !== generation || id !== peerId) return;
      if (info) info = { ...info, muted: !next };
      muteError = describeError(err);
    } finally {
      if (gen === generation && id === peerId) muteBusy = false;
    }
  }

  // A cleared timer must not fire after the panel closes (or the peer changes).
  $effect(() => () => {
    if (copiedTimer) clearTimeout(copiedTimer);
  });

  async function copyLink() {
    if (!shareLink) return;
    try {
      await navigator.clipboard.writeText(shareLink);
      copied = true;
      if (copiedTimer) clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => {
        copied = false;
        copiedTimer = null;
      }, 1500);
    } catch {
      /* clipboard unavailable */
    }
  }

  async function save(message: Message) {
    if (saved[message.id] === "Сохранение…") return;
    const gen = generation;
    const id = peerId;
    saved = { ...saved, [message.id]: "Сохранение…" };
    try {
      await api.saveFile(message.peerId, message.id, accountSlot);
      if (gen !== generation || id !== peerId) return;
      saved = { ...saved, [message.id]: "Сохранено" };
    } catch (err) {
      if (gen !== generation || id !== peerId) return;
      saved = { ...saved, [message.id]: describeError(err) };
    }
  }

  function preservesCanonicalTarget(originalHref: string, cleanedHref: string): boolean {
    try {
      const original = new URL(originalHref);
      const cleaned = new URL(cleanedHref);
      return (
        original.protocol === cleaned.protocol &&
        original.hostname === cleaned.hostname &&
        original.port === cleaned.port &&
        original.pathname === cleaned.pathname &&
        original.username === cleaned.username &&
        original.password === cleaned.password
      );
    } catch {
      return false;
    }
  }

  $effect(() => {
    if (pendingLinkConfirm && linkConfirmCancelBtn && !linkConfirmOpened) {
      linkConfirmOpened = true;
      if (!linkConfirmReturn) {
        linkConfirmReturn =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
      }
      linkConfirmCancelBtn.focus();
    } else if (!pendingLinkConfirm && linkConfirmOpened) {
      linkConfirmOpened = false;
      if (linkConfirmReturn?.isConnected) linkConfirmReturn.focus();
      linkConfirmReturn = null;
    }
  });

  function trapLinkConfirmTab(event: KeyboardEvent) {
    trapFocusInContainer(event, linkConfirmBoxEl);
  }

  function confirmLinkNavigation(
    decision: Extract<LinkDecision, { kind: "confirm" }>,
  ): Promise<boolean> {
    resolvePendingLinkConfirm(false);
    linkConfirmReturn =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return new Promise<boolean>((resolve) => {
      const entry = { decision, resolve };
      activeLinkConfirm = entry;
      pendingLinkConfirm = entry;
    });
  }

  async function openExternalLink(request: LinkOpenRequest) {
    const linkOpts = {
      mode: settings.linkGuardMode,
      allowlist: settings.linkGuardAllowlist,
    };
    const initialDecision = assessWebLink(request, linkOpts);
    if (initialDecision.kind === "reject") return;

    const cleaned = cleanUrlForOpen(initialDecision.href);
    const candidateHref = preservesCanonicalTarget(initialDecision.href, cleaned)
      ? cleaned
      : initialDecision.href;
    const decision = assessWebLink(
      { href: candidateHref, label: request.label },
      linkOpts,
    );

    const gen = generation;
    const id = peerId;
    const currentSlot = slot;
    const job = startAccountJob(currentSlot);
    const seq = ++linkOpenSeq;
    const isCurrent = () =>
      gen === generation &&
      id === peerId &&
      currentSlot === slot &&
      accountJobIsCurrent(job) &&
      seq === linkOpenSeq;

    await openCheckedLink(decision, confirmLinkNavigation, isCurrent, async (href) => {
      try {
        await api.openCheckedExternalUrl(href);
      } catch {
        /* opener unavailable or rejected */
      }
    });
  }

  function fileTitle(message: Message): string {
    return message.fileName || (message.kind === "voice" ? "Голосовое сообщение" : "Файл");
  }

  // Full-screen viewer for media.
  let thumb = $state<string | null>(null);
  let full = $state<string | null>(null);
  let viewerError = $state("");
  let viewerBytes = $state(0);
  const viewerVideo = $derived(
    viewer?.kind === "video" || viewer?.kind === "gif" || viewer?.kind === "round",
  );

  /** The viewer is a modal: focus it on open, trap Tab, restore on close. */
  let viewerEl = $state<HTMLDivElement>();
  let viewerOpened = false;
  let viewerReturn: HTMLElement | null = null;

  $effect(() => {
    if (viewer && viewerEl && !viewerOpened) {
      viewerOpened = true;
      viewerReturn =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      viewerEl.focus();
    } else if (!viewer && viewerOpened) {
      viewerOpened = false;
      if (viewerReturn?.isConnected) viewerReturn.focus();
      viewerReturn = null;
    }
  });

  function trapViewerTab(event: KeyboardEvent) {
    if (event.key !== "Tab" || !viewerEl) return;
    const focusable = [
      ...viewerEl.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], video[controls], [tabindex]:not([tabindex="-1"])',
      ),
    ];
    if (focusable.length === 0) {
      event.preventDefault();
      viewerEl.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    // The container itself is the starting point: Tab must enter the modal.
    const outside = active === viewerEl || !viewerEl.contains(active);
    if (event.shiftKey && (active === first || outside)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || outside)) {
      event.preventDefault();
      first.focus();
    }
  }

  $effect(() => {
    const message = viewer;
    thumb = null;
    full = null;
    viewerError = "";
    viewerBytes = 0;
    if (!message) return;
    let live = true;
    messageImageUrl(message.peerId, message.id, accountSlot).then(
      (url) => live && (thumb = url),
      () => {},
    );
    if (message.playable) {
      let downloading = true;
      messageFileUrl(message.peerId, message.id, (bytes) => live && (viewerBytes = bytes), accountSlot).then(
        (url) => {
          downloading = false;
          if (live) full = url;
        },
        (err) => {
          downloading = false;
          if (live) viewerError = describeError(err);
        },
      );
      return () => {
        live = false;
        if (downloading) {
          void api.cancelDownload(message.peerId, message.id, accountSlot).catch(() => {});
        }
      };
    }
    return () => (live = false);
  });

  function onkeydown(event: KeyboardEvent) {
    if (event.key === "Tab") {
      if (!docked && !viewer && !pendingLinkConfirm && !overlayAboveDrawerOpen()) {
        trapFocusInContainer(event, panelEl);
      }
      return;
    }
    if (event.key !== "Escape") return;
    // Capture + stopImmediate: a VoiceRecorder underneath also listens on the
    // window bubble phase; closing the panel must peel ONE layer, not also
    // cancel the recording (review finding 9). The docked panel owns no layer
    // and must let the key through.
    if (pendingLinkConfirm) {
      event.preventDefault();
      event.stopImmediatePropagation();
      resolvePendingLinkConfirm(false);
    } else if (viewer) {
      event.preventDefault();
      event.stopImmediatePropagation();
      viewer = null;
    } else if (!docked) {
      event.preventDefault();
      event.stopImmediatePropagation();
      onclose();
    }
  }

  /**
   * A vertical mouse wheel scrolls the tab strip sideways. Added by hand:
   * Svelte's own wheel handlers are passive and cannot stop the page scroll.
   */
  function sidewaysWheel(strip: HTMLElement) {
    const onwheel = (event: WheelEvent) => {
      if (strip.scrollWidth <= strip.clientWidth || event.deltaX !== 0) return;
      event.preventDefault();
      strip.scrollLeft += event.deltaY;
    };
    strip.addEventListener("wheel", onwheel, { passive: false });
    return () => strip.removeEventListener("wheel", onwheel);
  }

  $effect(() => {
    const strip = tabsEl;
    const pill = pillEl;
    void tabs;
    if (!strip || !pill) {
      pillSpring = null;
      lastPillActive = null;
      return;
    }
    const spring = createPillSpring(strip, pill, "x");
    pillSpring = spring;
    lastPillActive = active;

    const syncImmediate = () => {
      spring.sync(active ? strip.querySelector<HTMLElement>('[role="tab"].on') : null, true);
    };

    let roRaf = 0;
    const scheduleSync = () => {
      if (roRaf) return;
      roRaf = requestAnimationFrame(() => {
        roRaf = 0;
        syncImmediate();
      });
    };

    const onScroll = () => {
      if (performance.now() < programmaticScrollUntil) return;
      scheduleSync();
    };

    syncImmediate();

    const observer = new ResizeObserver(scheduleSync);
    observer.observe(strip);
    for (const tab of strip.querySelectorAll<HTMLElement>('[role="tab"]')) observer.observe(tab);
    strip.addEventListener("scroll", onScroll, { passive: true });

    return () => {
      if (roRaf) cancelAnimationFrame(roRaf);
      clearProgrammaticScrollSync();
      programmaticScrollUntil = 0;
      strip.removeEventListener("scroll", onScroll);
      observer.disconnect();
      spring.destroy();
      if (pillSpring === spring) pillSpring = null;
    };
  });

  $effect(() => {
    const currentActive = active;
    void tabs;
    const strip = tabsEl;
    const spring = pillSpring;
    if (!strip || !spring) return;
    const immediate = lastPillActive === null || lastPillActive === currentActive;
    lastPillActive = currentActive;
    spring.sync(
      currentActive ? strip.querySelector<HTMLElement>('[role="tab"].on') : null,
      immediate,
    );
  });
</script>

<svelte:window onkeydowncapture={onkeydown} {onvisibilitychange} />

{#if !docked}
  <div class="backdrop" onclick={onclose} role="presentation"></div>
{/if}
<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<aside
  class="panel"
  class:docked
  class:glass-panel={!docked}
  role={docked ? undefined : "dialog"}
  aria-modal={docked ? undefined : "true"}
  aria-label="Информация о чате"
  tabindex={docked ? undefined : -1}
  bind:this={panelEl}
>
  <header>
    <span>{profile ? "Мой профиль" : "Информация"}</span>
    <button type="button" class="close" onclick={onclose} aria-label="Закрыть">
      <Icon name="close" size={16} />
    </button>
  </header>

  {#if error}
    <div class="error" role="alert">
      <p>{error}</p>
      <button class="retry" onclick={() => (infoRetry += 1)}>Повторить</button>
    </div>
  {:else if !info}
    <p class="dim loading">Загрузка…</p>
  {:else}
    <div class="hero" style:--hero-tint={AVATAR_TINTS[Math.abs(info.id) % AVATAR_TINTS.length]}>
      <Avatar
        peerId={info.id}
        photoId={info.photoId}
        {title}
        saved={info.kind === "saved" && !profile}
        size={120}
      />
      <h2>{title}</h2>
      <p class="dim">{subtitle}</p>
    </div>

    {#if telegramWarnings?.scam || telegramWarnings?.fake || scamMatch}
      <div class="warnings" role="status">
        {#if telegramWarnings?.scam}
          <div class="warning-badge telegram">Метка Telegram: Мошенничество (Scam)</div>
        {/if}
        {#if telegramWarnings?.fake}
          <div class="warning-badge telegram">Метка Telegram: Фейк (Fake)</div>
        {/if}
        {#if scamMatch}
          <div class="warning-badge registry">
            <span class="warning-text">Есть запись в {scamMatch.sourceId}</span>
            {#if scamMatch.evidenceUrl}
              <button
                type="button"
                class="link warning-link"
                onclick={() =>
                  void openExternalLink({
                    href: scamMatch!.evidenceUrl,
                    label: scamMatch!.evidenceUrl,
                  })}
              >
                {scamMatch.evidenceUrl}
              </button>
            {/if}
          </div>
        {/if}
      </div>
    {/if}

    {#if canMute || (isGroupLike && shareLink)}
      <div class="actions">
        {#if canMute}
          <button class="tile" use:squish={{ dragPull: true, scale: 0.94, tilt: true }} onclick={toggleMute} disabled={muteBusy} aria-busy={muteBusy}>
            {#if info.muted}
              <Icon name="mute" size={20} />
            {:else}
              <Icon name="unmute" size={20} />
            {/if}
            <span>Уведомления: {info.muted ? "Выкл." : "Вкл."}</span>
          </button>
        {/if}
        {#if isGroupLike && shareLink}
          <button class="tile" use:squish={{ dragPull: true, scale: 0.94, tilt: true }} onclick={copyLink}>
            <Icon name="link" size={20} />
            <span>{copied ? "Скопировано" : "Ссылка"}</span>
          </button>
        {/if}
      </div>
      {#if muteError}<p class="error small" role="alert">{muteError}</p>{/if}
    {/if}

    {#if info.phone || info.username || info.birthday || info.about || info.commonChats || info.inviteLink || seen}
      <dl class="card">
        {#if info.phone}
          <div class="row">
            <span class="ico"><Icon name="phone" size={18} /></span>
            <div><dd>+{info.phone}</dd><dt>Телефон</dt></div>
          </div>
        {/if}
        {#if info.username}
          <div class="row">
            <span class="ico"><Icon name="at" size={18} /></span>
            <div>
              <dd>
                <button
                  type="button"
                  class="link"
                  onclick={() =>
                    void openExternalLink({
                      href: `https://t.me/${info?.username}`,
                      label: `@${info?.username}`,
                    })}
                >
                  @{info.username}
                </button>
              </dd>
              <dt>{isGroupLike ? "Ссылка" : "Имя пользователя"}</dt>
            </div>
          </div>
        {/if}
        {#if info.birthday}
          <div class="row">
            <span class="ico"><Icon name="gift" size={18} /></span>
            <div><dd>{birthdayText(info.birthday)}</dd><dt>День рождения</dt></div>
          </div>
        {/if}
        {#if info.about}
          <div class="row">
            <span class="ico"><Icon name="info-circle" size={18} /></span>
            <div><dd class="about">{info.about}</dd><dt>{isGroupLike ? "Описание" : "О себе"}</dt></div>
          </div>
        {/if}
        {#if seen && !isGroupLike}
          <div class="row">
            <span class="ico"><Icon name="clock" size={18} /></span>
            <div>
              <dd>{presenceText({ kind: seen.kind as Presence["kind"], at: seen.at }, now)}</dd>
              <dt>Был(а) в сети</dt>
            </div>
          </div>
        {/if}
        {#if info.commonChats}
          <div class="row">
            <span class="ico"><Icon name="users" size={18} /></span>
            <div>
              <dd>{formatCount(info.commonChats)} {plural(info.commonChats, "общая группа", "общие группы", "общих групп")}</dd>
              <dt>Общие группы</dt>
            </div>
          </div>
        {/if}
        {#if !isGroupLike && settings.theLookerEnabled}
          {@const lookerRows = getLookerHistory(slot, peerId)}
          {#if lookerRows.length > 0}
            <div class="row looker-row">
              <span class="ico"><Icon name="eye" size={18} /></span>
              <div>
                <dd class="looker-dd">
                  {#each lookerRows.slice(0, 3) as item (`${item.peerId}:${item.at}`)}
                    {#if onopenchat}
                      <button
                        type="button"
                        class="link looker-jump"
                        onclick={() => onopenchat({ id: item.peerId })}
                      >{formatLookerStatus(item, now * 1000)}</button>
                    {:else}
                      <span class="looker-item">{formatLookerStatus(item, now * 1000)}</span>
                    {/if}
                  {/each}
                </dd>
                <dt>Активность в общих чатах (TheLooker)</dt>
              </div>
            </div>
          {/if}
        {/if}
        {#if info.inviteLink}
          <div class="row">
            <span class="ico"><Icon name="link" size={18} /></span>
            <div>
              <dd>
                <button
                  type="button"
                  class="link"
                  onclick={() =>
                    void openExternalLink({
                      href: info?.inviteLink ?? "",
                      label: info?.inviteLink ?? "",
                    })}
                >
                  {info.inviteLink}
                </button>
              </dd>
              <dt>Ссылка-приглашение</dt>
            </div>
          </div>
        {/if}
      </dl>
    {/if}

    {#if tabs.length}
      <div
        class="tabs"
        role="tablist"
        tabindex="-1"
        bind:this={tabsEl}
        {@attach sidewaysWheel}
      >
        <div class="tab-pill" bind:this={pillEl} aria-hidden="true"></div>
        {#each tabs as tab (tab.kind)}
          <button
            role="tab"
            aria-selected={active === tab.kind}
            class:on={active === tab.kind}
            onclick={(event) => {
              select(tab.kind);
              scrollTabIntoView(event.currentTarget);
            }}
          >
            {tab.label} <span class="count">{formatCount(tab.count)}</span>
          </button>
        {/each}
      </div>

      <div class="content">
        {#if active === "media"}
          <div class="grid">
            {#each current.items as message (message.id)}
              <div class="cell">
                <MessageImage {message} cover targetWidth={128} onopen={() => (viewer = message)} />
              </div>
            {/each}
          </div>
        {:else if active === "link"}
          <ul class="list">
            {#each current.items as message (message.id)}
              {@const links = extractUrlsFromTextAndEntities(message.text, message.entities)}
              <li class="item">
                <span class="ico small"><Icon name="link" size={18} /></span>
                <div class="grow">
                  {#each links as item, idx (`${item.href}\0${item.label ?? ""}\0${idx}`)}
                    <div class="link-entry">
                      <button
                        type="button"
                        class="link url"
                        onclick={() => void openExternalLink(item)}
                      >
                        {item.label || item.href}
                      </button>
                      {#if item.label && item.label !== item.href}
                        <span class="dim meta link-target">{item.href}</span>
                      {/if}
                    </div>
                  {/each}
                  <p class="snippet">{message.text}</p>
                  <p class="dim meta">{formatDay(message.date)}</p>
                </div>
              </li>
            {/each}
          </ul>
        {:else if active}
          <ul class="list">
            {#each current.items as message (message.id)}
              <li>
                <button
                  class="item file"
                  onclick={() => save(message)}
                  disabled={saved[message.id] === "Сохранение…"}
                  aria-busy={saved[message.id] === "Сохранение…"}
                >
                  <span class="ico small">
                    {#if active === "file"}
                      <Icon name="file" size={18} />
                    {:else}
                      <Icon name="music" size={18} />
                    {/if}
                  </span>
                  <span class="grow">
                    <span class="name">{fileTitle(message)}</span>
                    <span class="dim meta">
                      {saved[message.id] ?? `${formatFileSize(message.fileSize)} · ${formatDay(message.date)}`}
                    </span>
                  </span>
                </button>
              </li>
            {/each}
          </ul>
        {/if}

        {#if current.error}
          <div class="error small" role="alert">
            <p>{current.error}</p>
            <button class="retry" onclick={() => { if (active) retryPage(active); }}>Повторить</button>
          </div>
        {/if}
        {#if current.loading}<p class="dim center">Загрузка…</p>{/if}
        {#if !current.items.length && current.done && !current.error}
          <p class="dim center">Пусто</p>
        {/if}
        {#if active === "media" && !allowMore && current.items.length >= MEDIA_GRID_CAP && !current.done}
          <button class="retry" onclick={() => { allowMore = true; void loadMore("media"); }}>Показать ещё</button>
        {:else if !current.done && !current.error}
          <div class="sentinel" bind:this={sentinel}></div>
        {/if}
      </div>
    {/if}
  {/if}
</aside>

{#if viewer}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <div class="viewer" bind:this={viewerEl} onkeydown={trapViewerTab} onclick={() => (viewer = null)} role="dialog" aria-modal="true" aria-label="Просмотр" tabindex="-1">
    <div class="viewer-bar">
      <button onclick={(event) => { event.stopPropagation(); viewer = null; }} aria-label="Закрыть">✕</button>
      {#if viewer.playable}
        {@const message = viewer}
        <button
          class="save"
          disabled={saved[message.id] === "Сохранение…"}
          aria-busy={saved[message.id] === "Сохранение…"}
          onclick={(event) => { event.stopPropagation(); void save(message); }}
        >
          {saved[message.id] ?? "Сохранить"}
        </button>
      {/if}
    </div>
    <!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -->
    <div class="stage" onclick={(event) => event.stopPropagation()}>
      {#if viewerVideo && full}
        <!-- svelte-ignore a11y_media_has_caption -->
        <video src={full} controls autoplay use:videoLifecycle></video>
      {:else if full && !viewerVideo}
        <img src={full} alt="" decoding="async" />
      {:else if viewer.playable && !viewerError}
        <Progress done={viewerBytes} total={viewer.fileSize} size={84} />
      {:else if thumb}
        <img src={thumb} alt="" decoding="async" />
      {:else}
        <Progress size={84} />
      {/if}
      {#if viewerError}<p class="error small" role="alert">{viewerError}</p>{/if}
    </div>
  </div>
{/if}

{#if pendingLinkConfirm}
  {@const decision = pendingLinkConfirm.decision}
  <div class="confirm">
    <button
      type="button"
      class="confirm-backdrop"
      onclick={() => resolvePendingLinkConfirm(false)}
      tabindex="-1"
      aria-hidden="true"
    ></button>
    <div
      class="confirm-box glass-panel"
      role="alertdialog"
      aria-modal="true"
      aria-label="Перейти по ссылке?"
      tabindex="-1"
      bind:this={linkConfirmBoxEl}
      onkeydown={trapLinkConfirmTab}
    >
      <h2>Перейти по ссылке?</h2>
      <p class="confirm-host">Домен: <strong>{decision.host}</strong></p>
      <ul class="confirm-reasons">
        {#each describeLinkReasons(decision.reasons) as reason}
          <li>{reason}</li>
        {/each}
      </ul>
      <p class="confirm-href">{decision.href}</p>
      <div class="confirm-actions">
        <button
          type="button"
          class="ghost"
          bind:this={linkConfirmCancelBtn}
          onclick={() => resolvePendingLinkConfirm(false)}
        >
          Отмена
        </button>
        <button
          type="button"
          class="danger"
          onclick={() => resolvePendingLinkConfirm(true)}
        >
          Открыть
        </button>
      </div>
    </div>
  </div>
{/if}

<style>
  .backdrop {
    position: absolute;
    inset: 0;
    z-index: calc(var(--z-panel, 25) - 1);
    background: var(--scrim);
    animation: info-backdrop-in 180ms ease both;
  }

  .panel {
    position: absolute;
    inset: 0 0 0 auto;
    z-index: var(--z-panel, 25);
    width: min(360px, 100%);
    display: flex;
    flex-direction: column;
    overflow-y: auto;
  }

  .panel > * {
    flex: none;
  }

  .panel:not(.docked) {
    margin: 8px 8px 8px 0;
    max-width: calc(100% - 16px);
    background: var(--glass-bg-elevated);
    backdrop-filter: var(--glass-blur);
    -webkit-backdrop-filter: var(--glass-blur);
    border: 1px solid var(--contour-edge);
    border-radius: var(--radius-sheet, 22px);
    box-shadow: var(--glass-shadow);
    animation: info-panel-in 240ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  @keyframes info-backdrop-in {
    from { opacity: 0; }
    to { opacity: 1; }
  }

  @keyframes info-panel-in {
    from {
      opacity: 0;
      transform: translateX(18px) scale(0.985);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  :global(:root[data-eco="true"]) .panel:not(.docked),
  :global(:root[data-hq="false"]) .panel:not(.docked) {
    background: var(--glass-panel-solid);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }

  @media (prefers-reduced-transparency: reduce) {
    .panel:not(.docked) {
      background: var(--glass-panel-solid);
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
  }

  .panel.docked {
    position: static;
    width: 100%;
    height: 100%;
    margin: 0;
    background: linear-gradient(165deg, var(--glass-bg-panel) 0%, var(--glass-panel-solid) 100%);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
    border: none;
    border-radius: 0;
    box-shadow: none;
  }

  header {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 52px;
    padding: 8px 8px 8px 16px;
    font-weight: 600;
  }

  .close {
    margin-left: auto;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 34px;
    height: 34px;
    padding: 0;
    border: 1px solid transparent;
    border-radius: 50%;
    background: transparent;
    color: var(--text-dim);
    font-weight: 400;
    transition: background 150ms ease, border-color 150ms ease, color 150ms ease, box-shadow 150ms ease;
  }

  .close:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 9%) 0%, rgb(255 255 255 / 2.5%) 100%),
      color-mix(in srgb, var(--bg-hover) 82%, rgb(16 21 30 / 72%));
    border-color: rgb(255 255 255 / 16%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 10%);
    color: var(--text);
  }

  :global(:root[data-theme="light"]) .close:hover {
    background: rgb(255 255 255 / 84%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%), 0 2px 8px rgb(15 23 42 / 8%);
    color: var(--text);
  }

  .hero {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    margin: 4px 12px 10px;
    padding: 14px 12px 16px;
    border-radius: 20px;
    background:
      radial-gradient(190px 120px at 50% 28%, color-mix(in srgb, var(--hero-tint, var(--accent)) 22%, transparent), transparent 72%),
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-raised) 76%, rgb(12 16 24 / 70%));
    border: 1px solid rgb(255 255 255 / 11%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 10%),
      0 4px 14px rgb(0 0 0 / 16%);
    text-align: center;
  }

  :global(:root[data-theme="light"]) .hero {
    background:
      radial-gradient(190px 120px at 50% 28%, color-mix(in srgb, var(--hero-tint, var(--accent)) 18%, transparent), transparent 72%),
      linear-gradient(180deg, rgb(255 255 255 / 86%) 0%, rgb(246 248 252 / 72%) 100%);
    border-color: rgb(15 23 42 / 11%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 94%),
      0 2px 10px rgb(15 23 42 / 6%);
  }

  h2 {
    margin: 10px 0 0;
    font-size: calc(19px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    overflow-wrap: anywhere;
  }

  p {
    margin: 0;
  }

  .loading,
  .error {
    padding: 16px;
  }

  .error.small {
    padding: 4px 16px 8px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  .retry {
    margin-top: 8px;
    padding: 6px 14px;
    border: 1px solid rgb(255 255 255 / 12%);
    border-radius: var(--radius-control, 12px);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 76%, rgb(10 14 22 / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--accent);
    transition: background 150ms ease, border-color 150ms ease, box-shadow 150ms ease;
  }

  .retry:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 9%) 0%, rgb(255 255 255 / 2.5%) 100%),
      color-mix(in srgb, var(--bg-hover) 82%, rgb(16 21 30 / 72%));
    border-color: color-mix(in srgb, var(--accent) 40%, rgb(255 255 255 / 18%));
  }

  :global(:root[data-theme="light"]) .retry {
    background: rgb(255 255 255 / 76%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%), 0 2px 6px rgb(15 23 42 / 6%);
  }

  :global(:root[data-theme="light"]) .retry:hover {
    background: rgb(255 255 255 / 92%);
    border-color: color-mix(in srgb, var(--accent) 42%, rgb(15 23 42 / 16%));
  }

  .error.small .retry {
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  .center {
    padding: 12px 16px;
    text-align: center;
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 8px;
    padding: 0 16px 16px;
  }

  .tile {
    flex: 1 1 110px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    padding: 10px 8px;
    border-radius: 16px;
    border: 1px solid rgb(255 255 255 / 11%);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 76%, rgb(10 14 22 / 68%));
    color: var(--accent);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 9%), 0 4px 12px rgb(0 0 0 / 14%);
    transition: background 150ms ease, border-color 150ms ease, box-shadow 150ms ease;
  }

  .tile:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 9%) 0%, rgb(255 255 255 / 2.5%) 100%),
      color-mix(in srgb, var(--bg-hover) 82%, rgb(16 21 30 / 72%));
    border-color: color-mix(in srgb, var(--accent) 42%, rgb(255 255 255 / 20%));
  }

  :global(:root[data-theme="light"]) .tile {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 84%) 0%, rgb(246 248 252 / 70%) 100%);
    border-color: rgb(15 23 42 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%), 0 2px 10px rgb(15 23 42 / 6%);
  }

  :global(:root[data-theme="light"]) .tile:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 94%) 0%, rgb(246 248 252 / 84%) 100%);
    border-color: color-mix(in srgb, var(--accent) 44%, rgb(15 23 42 / 14%));
  }

  .tile span {
    color: var(--text);
    text-align: center;
  }

  .card {
    margin: 0 16px 12px;
    padding: 4px 0;
    border-radius: 14px;
    border: 1px solid rgb(255 255 255 / 11%);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-raised) 80%, rgb(12 16 24 / 72%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 9%),
      0 4px 14px rgb(0 0 0 / 16%);
  }

  :global(:root[data-theme="light"]) .card {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 84%) 0%, rgb(246 248 252 / 70%) 100%);
    border-color: rgb(15 23 42 / 11%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 92%),
      0 2px 10px rgb(15 23 42 / 6%);
  }

  .row {
    display: flex;
    align-items: flex-start;
    gap: 14px;
    padding: 10px 16px;
    min-width: 0;
  }

  .row > div {
    min-width: 0;
  }

  .ico {
    flex: none;
    width: 32px;
    height: 32px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 10px;
    background: var(--icon-tile-bg);
    border: 1px solid var(--icon-tile-border);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text-dim);
    transition: background 150ms ease, border-color 150ms ease, color 150ms ease;
  }

  .row:hover .ico,
  .item:hover .ico {
    background: var(--icon-tile-hover-bg);
    border-color: var(--icon-tile-hover-border);
    color: var(--accent);
  }

  .ico.small {
    width: 40px;
    height: 40px;
  }

  dd {
    margin: 0;
    overflow-wrap: anywhere;
    user-select: text;
    -webkit-user-select: text;
  }

  .about {
    white-space: pre-wrap;
  }

  dt {
    margin-top: 2px;
    color: var(--text-dim);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  .link {
    padding: 0;
    background: none;
    color: var(--accent);
    font: inherit;
    text-align: left;
    overflow-wrap: anywhere;
  }

  .looker-dd {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .looker-jump {
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
  }

  .looker-item {
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    color: var(--text);
  }

  .tabs {
    position: relative;
    display: flex;
    gap: 4px;
    padding: 6px 12px;
    overflow-x: auto;
    border-bottom: 1px solid var(--contour-edge);
    scrollbar-width: thin;
  }

  .tab-pill {
    position: absolute;
    top: 0;
    left: 0;
    z-index: 0;
    pointer-events: none;
    opacity: 0;
    border-radius: var(--radius-pill, 9999px);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 13%) 0%, rgb(255 255 255 / 3%) 48%, rgb(0 0 0 / 8%) 100%),
      color-mix(in srgb, var(--accent) 22%, rgb(18 23 34 / 78%));
    border: 1px solid color-mix(in srgb, var(--accent) 52%, rgb(255 255 255 / 28%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 22%),
      inset 0 -1px 0 rgb(0 0 0 / 24%),
      0 2px 10px color-mix(in srgb, var(--accent) 18%, transparent);
  }

  :global(:root[data-theme="light"]) .tab-pill {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 92%) 0%, rgb(255 255 255 / 68%) 100%),
      color-mix(in srgb, var(--accent) 18%, rgb(255 255 255 / 92%));
    border-color: color-mix(in srgb, var(--accent) 55%, rgb(15 23 42 / 18%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 96%),
      0 2px 8px color-mix(in srgb, var(--accent) 14%, transparent);
  }

  .tabs button {
    position: relative;
    z-index: 1;
    flex: none;
    padding: 7px 12px;
    border-radius: var(--radius-pill, 9999px);
    background: transparent;
    color: var(--text-dim);
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
  }

  .tabs button.on {
    color: var(--accent);
  }

  .count {
    opacity: 0.7;
  }

  .grid {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 4px;
    padding: 12px;
  }

  .cell {
    aspect-ratio: 1;
    min-width: 0;
    border-radius: 8px;
    overflow: hidden;
    content-visibility: auto;
    contain-intrinsic-size: auto 120px;
  }

  .list {
    margin: 0;
    padding: 4px 0;
    list-style: none;
  }

  .item {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    width: 100%;
    padding: 8px 16px;
    min-width: 0;
    text-align: left;
    /* Offscreen rows skip paint like .cell; auto remembers the rendered
       height (56px is only the first estimate) so scrolling stays stable. */
    content-visibility: auto;
    contain-intrinsic-size: auto 56px;
  }

  button.item {
    background: transparent;
    color: var(--text);
    font-weight: 400;
    border-radius: 0;
  }

  button.item:hover {
    background: var(--bg-hover);
  }

  .grow {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .meta {
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  .url {
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
  }

  .snippet {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    overflow-wrap: anywhere;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .sentinel {
    height: 1px;
  }

  .viewer {
    position: fixed;
    inset: 0;
    z-index: var(--z-viewer, 60);
    display: flex;
    flex-direction: column;
    background: rgb(0 0 0 / 92%);
  }

  .viewer-bar {
    flex: none;
    display: flex;
    justify-content: space-between;
    padding: 10px 12px;
  }

  .viewer-bar button {
    padding: 8px 14px;
    border-radius: 18px;
    background: rgb(255 255 255 / 12%);
    color: #fff;
  }

  .stage {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 0 16px 16px;
  }

  .stage img,
  .stage video {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
  }

  .warnings {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 0 16px 12px;
  }

  .warning-badge {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
    padding: 9px 12px;
    border-radius: 12px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    line-height: 1.35;
    border: 1px solid color-mix(in srgb, var(--danger, #e5484d) 35%, transparent);
    background: color-mix(in srgb, var(--danger, #e5484d) 12%, transparent);
    color: var(--danger, #e5484d);
  }

  .warning-badge.registry {
    border-color: color-mix(in srgb, var(--warn, #e59500) 40%, transparent);
    background: color-mix(in srgb, var(--warn, #e59500) 12%, transparent);
    color: var(--text);
  }

  .warning-badge.registry .warning-text {
    font-weight: 600;
  }

  .warning-link {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
  }

  .link-entry {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
  }

  .link-target {
    overflow-wrap: anywhere;
  }

  .confirm {
    position: fixed;
    inset: 0;
    z-index: var(--z-confirm, 55);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
  }

  .confirm-backdrop {
    position: absolute;
    inset: 0;
    padding: 0;
    border: none;
    border-radius: 0;
    background: var(--scrim);
    cursor: default;
  }

  .confirm-box {
    position: relative;
    width: min(420px, 100%);
    max-height: calc(100dvh - 32px);
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 22px 24px;
    border-radius: var(--radius-card, 22px);
  }

  .confirm-box h2 {
    margin: 0;
    font-size: calc(18px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .confirm-host,
  .confirm-href {
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    overflow-wrap: anywhere;
  }

  .confirm-host strong {
    color: var(--text);
  }

  .confirm-reasons {
    margin: 0;
    padding-left: 18px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    color: var(--text);
    line-height: 1.4;
  }

  .confirm-href {
    padding: 8px 10px;
    border: 1px solid rgb(255 255 255 / 12%);
    border-radius: 10px;
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 78%, rgb(10 14 22 / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
  }

  :global(:root[data-theme="light"]) .confirm-href {
    background: rgb(255 255 255 / 76%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  .confirm-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 4px;
  }

  .confirm-actions .danger {
    background: var(--danger);
    color: var(--danger-text);
  }
</style>
