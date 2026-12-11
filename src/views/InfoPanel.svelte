<script lang="ts">
  import { tick, untrack } from "svelte";
  import { cleanUrlForOpen } from "../lib/urlCleaner";
  import {
    accountJobIsCurrent,
    acquireMessageFileUrl,
    api,
    avatarUrl,
    deletedMediaUrl,
    describeError,
    formatDay,
    formatCount,
    formatFileSize,
    messageImageUrl,
    presenceText,
    startAccountJob,
    type AccountJob,
    type GroupMemberRow,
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
  import { showToast } from "../lib/notify.svelte";
  import { formatMaskedPhone } from "../lib/phoneMask";
  import { resolvePhoneRegion } from "../lib/phoneRegion";
  import { sanitizeDisplayLabel, stripZalgo } from "../lib/textSanitize";
  import { fallbackPeerTint } from "../lib/peerTint";
  import { getLookerHistory, formatLookerStatus } from "../lib/theLooker.svelte";
  import { estimateAccountRegistration, extractPeerIdPair } from "../lib/accountAge";
  import Avatar from "../lib/Avatar.svelte";
  import ClientBadges from "../lib/ClientBadges.svelte";
  import Icon, { type IconName } from "../lib/Icon.svelte";
  import Progress from "../lib/Progress.svelte";
  import MessageImage from "../lib/MessageImage.svelte";
  import { createPillSpring, squish } from "../lib/liquidGlass";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "../lib/overlay";
  import {
    portalToOverlays,
    viewerBackdropTransition,
    viewerChromeTransition,
    viewerMediaTransition,
  } from "../lib/portal";
  import { pluginEngine } from "../lib/plugins/engine.svelte";
  import type { ProfileRenderRow } from "../lib/plugins/types";
  import RestrictionsPanel from "../lib/RestrictionsPanel.svelte";
  import WelcomeTemplatesPanel from "../lib/WelcomeTemplatesPanel.svelte";
  import SignedGiftModal from "../lib/SignedGiftModal.svelte";
  import QrProfileModal from "../lib/QrProfileModal.svelte";
  import { blockedPeersFor, blockedPeersReady, refreshBlockedPeers, setPeerBlocked } from "../lib/moderation.svelte";

  const AVATAR_TINTS = ["#e17076", "#7bc862", "#e5ca77", "#65aadd", "#a695e7", "#ee7aae", "#6ec9cb"];
  let qrModalOpen = $state(false);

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
    onopenchat?: (target: { id: number; kind?: "group"; title?: string; photoId?: string | null }) => void;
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
  const TAB_ICONS = {
    media: "image", file: "file", link: "link", voice: "voice-wave", audio: "music",
  } as const satisfies Record<SharedKind, IconName>;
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
  let phoneRevealed = $state(false);
  $effect(() => {
    if (settings.streamerMode) {
      phoneRevealed = false;
    }
  });
  let membersOpen = $state(false);
  let members = $state.raw<GroupMemberRow[]>([]);
  let membersLoading = $state(false);
  let membersError = $state("");
  let technicalOpen = $state(false);
  let signedGiftOpen = $state(false);
  let profileJob: AccountJob;
  let pluginProfileRows = $state.raw<ProfileRenderRow[]>([]);
  let blockBusy = $state(false);
  let blockError = $state("");
  const canBlock = $derived(!profile && info?.kind === "user");
  const blockReady = $derived(blockedPeersReady(accountSlot));
  const blocked = $derived(Boolean(info && blockedPeersFor(accountSlot).has(info.id)));

  async function checkBlockedStatus() {
    const job = startAccountJob(accountSlot);
    const id = peerId;
    const gen = generation;
    const ready = await refreshBlockedPeers(accountSlot);
    if (gen === generation && peerId === id && accountJobIsCurrent(job)) {
      blockError = ready ? "" : "Не удалось загрузить список блокировок.";
    }
  }

  $effect(() => {
    if (canBlock && !blockReady) void checkBlockedStatus();
  });

  async function toggleBlocked() {
    if (!canBlock || blockBusy) return;
    if (!blockReady) {
      await checkBlockedStatus();
      return;
    }
    const job = startAccountJob(accountSlot);
    const id = peerId;
    const gen = generation;
    const current = () => gen === generation && peerId === id && accountJobIsCurrent(job);
    if (!current()) return;
    blockError = "";
    blockBusy = true;
    try {
      await setPeerBlocked(accountSlot, id, !blocked);
    } catch (error) {
      if (current()) blockError = describeError(error);
    } finally {
      if (current()) blockBusy = false;
    }
  }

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
  let avatarViewerUrl = $state<string | null>(null);
  let avatarViewerTitle = $state("");
  let avatarOpening = $state(false);
  let avatarViewerSeq = 0;
  let avatarViewerEl = $state<HTMLDivElement>();
  let avatarViewerOpened = false;
  let avatarViewerReturn: HTMLElement | null = null;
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
  let tabsDragging = $state(false);
  let tabsFadeLeft = $state(false);
  let tabsFadeRight = $state(false);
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
    if (!strip) return;
    programmaticScrollUntil = performance.now() + 360;
    const reduceMotion =
      document.documentElement.dataset.reducedMotion === "true" ||
      (typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    const pad = 12;
    const left = button.offsetLeft;
    const right = left + button.offsetWidth;
    let targetLeft = strip.scrollLeft;
    if (left - pad < strip.scrollLeft) {
      targetLeft = Math.max(0, left - pad);
    } else if (right + pad > strip.scrollLeft + strip.clientWidth) {
      targetLeft = Math.min(
        Math.max(0, strip.scrollWidth - strip.clientWidth),
        right + pad - strip.clientWidth,
      );
    }
    if (Math.abs(targetLeft - strip.scrollLeft) >= 1) {
      strip.scrollTo({
        left: targetLeft,
        behavior: reduceMotion ? "instant" : "smooth",
      });
    }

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

  async function toggleGroupMembers() {
    if (membersOpen) {
      membersOpen = false;
      return;
    }
    membersOpen = true;
    if (members.length > 0 || membersLoading) return;
    const gen = generation;
    const job = startAccountJob(accountSlot);
    membersLoading = true;
    membersError = "";
    try {
      const result = await api.groupMembers(peerId, 200, accountSlot);
      if (gen !== generation || !accountJobIsCurrent(job)) return;
      members = result;
    } catch (err) {
      if (gen === generation && accountJobIsCurrent(job)) {
        membersError = describeError(err);
      }
    } finally {
      if (gen === generation) membersLoading = false;
    }
  }

  $effect(() => {
    const id = peerId;
    void slot;
    void infoRetry;
    const gen = ++generation;
    profileJob = startAccountJob(accountSlot);
    let current = true;
    info = null;
    seen = null;
    scamMatch = null;
    error = "";
    active = null;
    mediaLimit = MEDIA_GRID_CAP;
    pages = {};
    saved = {};
    viewer = null;
    avatarViewerSeq += 1;
    avatarViewerUrl = null;
    avatarViewerTitle = "";
    avatarOpening = false;
    muteError = "";
    muteBusy = false;
    blockBusy = false;
    blockError = "";
    phoneRevealed = false;
    membersOpen = false;
    members = [];
    membersLoading = false;
    membersError = "";
    technicalOpen = false;
    signedGiftOpen = false;
    qrModalOpen = false;
    copied = false;
    if (copiedTimer) {
      clearTimeout(copiedTimer);
      copiedTimer = null;
    }
    copiedField = null;
    if (copiedFieldTimer) {
      clearTimeout(copiedFieldTimer);
      copiedFieldTimer = null;
    }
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
    void infoRetry;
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
        : sanitizeDisplayLabel(info.title) || "Без названия",
  );
  const profileTint = $derived(info ? fallbackPeerTint(info.id) : undefined);

  $effect(() => {
    const cur = info;
    pluginProfileRows = [];
    if (!cur || !pluginEngine.hasProfileHooks) {
      return;
    }
    let alive = true;
    const gen = generation;
    void pluginEngine
      .runProfileRender({
        peerId: cur.id,
        kind: cur.kind,
        title: cur.title || "",
        username: cur.username ?? null,
      })
      .then((rows) => {
        if (alive && gen === generation) {
          pluginProfileRows = rows;
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  });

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
    const d = Number(day);
    const name = MONTHS[Number(month) - 1];
    if (!name || !Number.isFinite(d) || d <= 0) return value;
    return year ? `${d} ${name} ${year}` : `${d} ${name}`;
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
    mediaLimit = MEDIA_GRID_CAP;
    if (!pages[kind]) void loadMore(kind);
  }

  /** Bound the media grid so a huge channel cannot mount thousands of cells.
   * Only the media grid is capped (it mounts a MessageImage per cell); the
   * link/file/voice/audio lists stay unbounded. When the cap is hit an explicit
   * "load more" button continues in bounded increments, so older items stay reachable. */
  const MEDIA_GRID_CAP = 240;
  let mediaLimit = $state(MEDIA_GRID_CAP);

  async function loadMore(kind: SharedKind) {
    if (document.visibilityState !== "visible") return;
    const page = pages[kind] ?? EMPTY;
    if (page.loading || page.done) return;
    if (kind === "media" && page.items.length >= mediaLimit) return;
    const gen = generation;
    const id = peerId;
    pages = { ...pages, [kind]: { ...page, loading: true, error: "" } };
    const last = page.items.length ? page.items[page.items.length - 1].id : null;
    try {
      const batch = await api.sharedMedia(id, kind, last, 60, accountSlot);
      if (gen !== generation || id !== peerId) return;
      const old = pages[kind] ?? EMPTY;
      const cleaned = kind === "media" ? batch : batch.map((m) => (m.stripped ? { ...m, stripped: null } : m));
      pages = {
        ...pages,
        [kind]: { items: [...old.items, ...cleaned], done: batch.length === 0, loading: false, error: "" },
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

  let copiedField = $state<string | null>(null);
  let copiedFieldTimer: ReturnType<typeof setTimeout> | null = null;

  let infoAlive = true;
  // A cleared timer must not fire after the panel closes (or the peer changes).
  $effect(() => () => {
    infoAlive = false;
    if (copiedTimer) clearTimeout(copiedTimer);
    if (copiedFieldTimer) clearTimeout(copiedFieldTimer);
  });

  async function copyLink() {
    if (!shareLink) return;
    const gen = generation;
    const id = peerId;
    try {
      await navigator.clipboard.writeText(shareLink);
      if (!infoAlive || gen !== generation || id !== peerId) return;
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

  const heroRawId = $derived.by(() => {
    if (!info) return "";
    const techRaw = info.technical?.rawId?.trim();
    if (techRaw && /^[1-9]\d{0,19}$/.test(techRaw)) return techRaw;
    if (!Number.isSafeInteger(info.id) || info.id === 0) return "";
    return extractPeerIdPair(info.id, info.kind).rawId;
  });

  async function copyInfoValue(value: string, label: string) {
    const gen = generation;
    const id = peerId;
    if (!navigator.clipboard?.writeText) {
      showToast("Буфер обмена недоступен", "error");
      return;
    }
    try {
      await navigator.clipboard.writeText(value);
      if (!infoAlive || gen !== generation || id !== peerId) return;
      copiedField = label;
      if (copiedFieldTimer) clearTimeout(copiedFieldTimer);
      copiedFieldTimer = setTimeout(() => {
        copiedField = null;
        copiedFieldTimer = null;
      }, 1400);
    } catch {
      if (!infoAlive || gen !== generation || id !== peerId) return;
      showToast("Не удалось скопировать", "error");
    }
  }

  function openDiscussion() {
    if (slot !== accountSlot || !accountJobIsCurrent(profileJob) || info?.id !== peerId || info.kind !== "channel") return;
    const discussion = info.linkedDiscussion;
    if (discussion) onopenchat?.({ ...discussion, kind: "group" });
  }

  function technicalJson(profile: PeerInfo, technical: NonNullable<PeerInfo["technical"]>): string {
    const flags = [...technical.flags];
    if (profile.muted) flags.push("muted");
    if (profile.telegramWarnings?.scam) flags.push("scam");
    if (profile.telegramWarnings?.fake) flags.push("fake");
    const discussion = profile.linkedDiscussion;
    // List each field explicitly because profile responses also contain private data.
    return JSON.stringify({
      id: { raw: technical.rawId, botApi: String(profile.id), type: technical.peerType },
      kind: profile.kind,
      title: profile.title,
      username: profile.username,
      members: profile.members,
      online: profile.online,
      commonChats: profile.commonChats,
      flags,
      linkedDiscussion: discussion ? { id: String(discussion.id), title: discussion.title } : null,
    }, null, 2);
  }

  async function save(message: Message) {
    if (message.exportProtected || saved[message.id] === "Сохранение…") return;
    const gen = generation;
    const id = peerId;
    saved = { ...saved, [message.id]: "Сохранение…" };
    try {
      const path = await api.saveFile(message.peerId, message.id, accountSlot);
      if (gen !== generation || id !== peerId) return;
      saved = { ...saved, [message.id]: `Сохранено: ${path}` };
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
    if (message.mediaPath) {
      deletedMediaUrl(message.peerId, message.id, accountSlot).then(
        (url) => {
          if (live) full = url;
        },
        (err) => {
          if (live) viewerError = describeError(err);
        },
      );
      return () => {
        live = false;
      };
    }
    messageImageUrl(message.peerId, message.id, accountSlot).then(
      (url) => {
        if (live) thumb = url;
      },
      (err) => {
        if (live && !message.playable) viewerError = describeError(err);
      },
    );
    if (message.playable) {
      const flight = acquireMessageFileUrl(
        message.peerId,
        message.id,
        (bytes) => live && (viewerBytes = bytes),
        accountSlot,
      );
      flight.promise.then(
        (url) => {
          if (live) full = url;
        },
        (err) => {
          if (live) viewerError = describeError(err);
        },
      );
      return () => {
        live = false;
        flight.release();
      };
    }
    return () => {
      live = false;
    };
  });

  function closeAvatarViewer() {
    avatarViewerSeq += 1;
    avatarViewerUrl = null;
    avatarViewerTitle = "";
    avatarOpening = false;
  }

  async function openHeroAvatar() {
    if (!info || !info.photoId || avatarOpening) return;
    if (info.kind === "saved" && !profile) return;
    const reqPeerId = info.id;
    const reqPhotoId = info.photoId;
    const reqSlot = accountSlot;
    const reqTitle = title;
    const reqGen = generation;
    const reqSeq = ++avatarViewerSeq;
    const job = startAccountJob(reqSlot);
    avatarOpening = true;
    try {
      const url = await avatarUrl(reqPeerId, reqPhotoId, reqSlot);
      if (
        !infoAlive ||
        reqSeq !== avatarViewerSeq ||
        reqGen !== generation ||
        !accountJobIsCurrent(job) ||
        info?.id !== reqPeerId ||
        info?.photoId !== reqPhotoId
      ) {
        return;
      }
      avatarViewerTitle = reqTitle;
      avatarViewerUrl = url;
    } catch (err) {
      if (infoAlive && reqSeq === avatarViewerSeq && reqGen === generation) {
        showToast(describeError(err), "error");
      }
    } finally {
      if (reqSeq === avatarViewerSeq) {
        avatarOpening = false;
      }
    }
  }

  $effect(() => {
    if (avatarViewerUrl && avatarViewerEl && !avatarViewerOpened) {
      avatarViewerOpened = true;
      avatarViewerReturn =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      avatarViewerEl.focus();
    } else if (!avatarViewerUrl && avatarViewerOpened) {
      avatarViewerOpened = false;
      if (avatarViewerReturn?.isConnected) avatarViewerReturn.focus();
      avatarViewerReturn = null;
    }
  });

  function trapAvatarViewerTab(event: KeyboardEvent) {
    trapFocusInContainer(event, avatarViewerEl);
  }

  function onkeydown(event: KeyboardEvent) {
    if (document.querySelector(".lock-overlay, .security-curtain")) return;
    if (event.key === "Tab") {
      if (!docked && !viewer && !avatarViewerUrl && !pendingLinkConfirm && !overlayAboveDrawerOpen()) {
        trapFocusInContainer(event, panelEl);
      }
      return;
    }
    if (event.key !== "Escape" || event.repeat) return;
    // Capture + stopImmediate: a VoiceRecorder underneath also listens on the
    // window bubble phase; closing the panel must peel ONE layer, not also
    // cancel the recording (review finding 9). The docked panel owns no layer
    // and must let the key through.
    if (pendingLinkConfirm) {
      event.preventDefault();
      event.stopImmediatePropagation();
      resolvePendingLinkConfirm(false);
    } else if (avatarViewerUrl) {
      event.preventDefault();
      event.stopImmediatePropagation();
      closeAvatarViewer();
    } else if (viewer) {
      event.preventDefault();
      event.stopImmediatePropagation();
      viewer = null;
    } else if (overlayAboveDrawerOpen(panelEl)) {
      return;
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
      if (event.ctrlKey || strip.scrollWidth <= strip.clientWidth || event.deltaX !== 0) return;
      const lineScale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? strip.clientWidth : 1;
      const delta = event.deltaY * lineScale;
      const max = strip.scrollWidth - strip.clientWidth;
      const next = Math.max(0, Math.min(max, strip.scrollLeft + delta));
      if (Math.abs(next - strip.scrollLeft) < 0.5) return;
      event.preventDefault();
      strip.scrollLeft = next;
    };
    strip.addEventListener("wheel", onwheel, { passive: false });
    return () => strip.removeEventListener("wheel", onwheel);
  }

  /**
   * LMB click-and-drag scrolling for the horizontal shared-media tab strip.
   * Captures the pointer only after a 6px horizontal threshold so normal tab
   * clicks and keyboard navigation remain immediate and unblocked.
   */
  function dragTabs(node: HTMLElement) {
    const controller = new AbortController();
    const listen = { signal: controller.signal };
    let gesture: { id: number; x: number; y: number; left: number; dragging: boolean } | null = null;
    let suppressClick = false;
    let clickReset = 0;

    function finish() {
      const current = gesture;
      if (!current) return;
      gesture = null;
      tabsDragging = false;
      if (current.dragging) {
        suppressClick = true;
        window.clearTimeout(clickReset);
        clickReset = window.setTimeout(() => {
          suppressClick = false;
        }, 0);
      }
      if (node.hasPointerCapture?.(current.id)) {
        node.releasePointerCapture(current.id);
      }
    }

    node.addEventListener(
      "pointerdown",
      (event) => {
        if (
          event.pointerType !== "mouse" ||
          !event.isPrimary ||
          event.button !== 0 ||
          gesture ||
          node.scrollWidth <= node.clientWidth
        ) {
          return;
        }
        suppressClick = false;
        window.clearTimeout(clickReset);
        gesture = {
          id: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          left: node.scrollLeft,
          dragging: false,
        };
      },
      listen,
    );

    window.addEventListener(
      "pointermove",
      (event) => {
        const current = gesture;
        if (!current || event.pointerId !== current.id) return;
        const dx = event.clientX - current.x;
        const dy = event.clientY - current.y;
        if (!current.dragging) {
          if (Math.abs(dx) < 6 || Math.abs(dx) < Math.abs(dy)) return;
          current.dragging = true;
          tabsDragging = true;
          node.setPointerCapture?.(current.id);
        }
        event.preventDefault();
        node.scrollLeft = current.left - dx;
      },
      { ...listen, passive: false },
    );

    const finishPointer = (event: PointerEvent) => {
      if (gesture?.id === event.pointerId) finish();
    };
    window.addEventListener("pointerup", finishPointer, listen);
    window.addEventListener("pointercancel", finishPointer, listen);
    node.addEventListener("lostpointercapture", finishPointer, listen);
    window.addEventListener("blur", finish, listen);

    node.addEventListener(
      "click",
      (event) => {
        if (!suppressClick || (event.isTrusted && event.detail === 0)) return;
        suppressClick = false;
        event.preventDefault();
        event.stopImmediatePropagation();
      },
      { ...listen, capture: true },
    );

    return () => {
      controller.abort();
      finish();
      window.clearTimeout(clickReset);
    };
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
    const initialActive = untrack(() => active);
    lastPillActive = initialActive;

    const updateEdgeFades = () => {
      const overflow = strip.scrollWidth - strip.clientWidth > 2;
      tabsFadeLeft = overflow && strip.scrollLeft > 4;
      tabsFadeRight = overflow && strip.scrollLeft < strip.scrollWidth - strip.clientWidth - 4;
    };

    const syncImmediate = (currentActive = untrack(() => active)) => {
      updateEdgeFades();
      spring.sync(currentActive ? strip.querySelector<HTMLElement>('[role="tab"].on') : null, true);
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
      updateEdgeFades();
    };

    syncImmediate(initialActive);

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
  class:accent-bg={settings.profileAccentBackground && Boolean(profileTint)}
  style:--profile-tint={settings.profileAccentBackground ? profileTint : undefined}
  class:glass-panel={!docked}
  role={docked ? undefined : "dialog"}
  aria-modal={docked ? undefined : "true"}
  aria-label="Информация о чате"
  tabindex={docked ? undefined : -1}
  bind:this={panelEl}
>
  <header>
    <span>{profile ? "Мой профиль" : "Информация"}</span>
    <button type="button" class="sheet-close-btn" onclick={onclose} aria-label="Закрыть">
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
      {#if info.photoId && !(info.kind === "saved" && !profile)}
        <button
          type="button"
          class="hero-avatar-bloom hero-avatar-trigger"
          aria-label="Открыть фотографию профиля"
          title="Открыть фотографию профиля"
          aria-busy={avatarOpening}
          disabled={avatarOpening}
          onclick={() => void openHeroAvatar()}
        >
          <Avatar
            peerId={info.id}
            photoId={info.photoId}
            {title}
            saved={false}
            size={120}
            slot={accountSlot}
          />
        </button>
      {:else}
        <div class="hero-avatar-bloom">
          <Avatar
            peerId={info.id}
            photoId={info.photoId}
            {title}
            saved={info.kind === "saved" && !profile}
            size={120}
            slot={accountSlot}
          />
        </div>
      {/if}
      <div class="profile-name">
        <h2>{title}</h2>
        {#if info.kind === "user" || info.kind === "saved"}
          <ClientBadges peerId={info.id} localProjectAlpha={profile || info.kind === "saved"} />
        {/if}
        {#if heroRawId}
          <button
            type="button"
            class="hero-id-pill"
            title="Нажмите, чтобы скопировать ID"
            aria-label={`Скопировать ID ${heroRawId}`}
            onclick={() => void copyInfoValue(heroRawId, "heroId")}
          >{heroRawId}<Icon name={copiedField === "heroId" ? "check-circle" : "copy"} size={13} tone="solid" /></button>
        {/if}
      </div>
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

    {@const canDiscuss = info.kind === "channel" && info.linkedDiscussion && onopenchat}
    {@const canSendGift = Boolean(accountSlot) && !profile && info.kind === "user" && !info.technical?.flags.includes("bot")}
    {@const hasQuickActions = (isGroupLike && shareLink) || canDiscuss || canSendGift || (canBlock && (blockReady || blockError))}
    {#if canMute}
      <div class="mute-card">
        <button
          type="button"
          class="mute-switch-row"
          role="switch"
          aria-checked={!info.muted}
          use:squish={{ scale: 0.98 }}
          onclick={toggleMute}
          disabled={muteBusy}
          aria-busy={muteBusy}
        >
          <span class="ico" class:muted-off={info.muted} aria-hidden="true">
            <Icon name={info.muted ? "bell-off" : "bell"} size={18} />
          </span>
          <span class="mute-switch-copy">
            <span class="mute-switch-title">Уведомления: <span class="mute-switch-sub">{info.muted ? "Выкл." : "Вкл."}</span></span>
          </span>
          <span class="mute-pill-track" class:on={!info.muted} aria-hidden="true">
            <span class="mute-pill-thumb"></span>
          </span>
        </button>
      </div>
      {#if muteError}<p class="error small" role="alert">{muteError}</p>{/if}
    {/if}
    {#if hasQuickActions}
      <div class="actions">
        {#if isGroupLike && shareLink}
          <button type="button" class="tile" use:squish={{ dragPull: true, scale: 0.94, tilt: true }} onclick={copyLink}>
            <Icon name={copied ? "check-circle" : "link"} size={18} />
            <span>{copied ? "Скопировано" : "Ссылка"}</span>
          </button>
        {/if}
        {#if canDiscuss}
          <button type="button" class="tile" use:squish={{ dragPull: true, scale: 0.94, tilt: true }} onclick={openDiscussion}>
            <Icon name="chat" size={18} />
            <span>Обсуждение</span>
          </button>
        {/if}
        {#if canSendGift}
          <button type="button" class="tile" onclick={() => (signedGiftOpen = true)}>
            <Icon name="gift" size={18} />
            <span>Подписанный подарок</span>
          </button>
        {/if}
        {#if canBlock && (blockReady || blockError)}
          {@const blockIcon = !blockReady ? "refresh" : blocked ? "user" : "ban"}
          <button type="button" class="tile" onclick={() => void toggleBlocked()} disabled={blockBusy} aria-busy={blockBusy}>
            <Icon name={blockBusy ? "loading-ring" : blockIcon} size={18} />
            <span>{!blockReady ? "Проверить блокировку" : blocked ? "Разблокировать" : "Заблокировать"}</span>
          </button>
        {/if}
      </div>
      {#if blockError}<p class="error small" role="alert">{blockError}</p>{/if}
    {/if}

    {#if info.id || info.phone || info.username || info.birthday || info.about || info.commonChats || info.inviteLink || seen}
      {@const regEstimate = !isGroupLike ? estimateAccountRegistration(info.id) : null}
      {@const idPair = extractPeerIdPair(info.id, info.kind)}
      {@const rawId = info.technical?.rawId ?? idPair.rawId}
      <dl class="card">
        {#if info.phone}
          {@const phoneMasked = settings.streamerMode || (settings.hidePhoneMode !== "off" && !phoneRevealed)}
          {@const phoneRegion = resolvePhoneRegion(info.phone, {
            masked: phoneMasked,
            streamerMode: settings.streamerMode,
            assumeE164: true,
          })}
          <div class="row">
            <span class="ico"><Icon name="phone" size={18} /></span>
            <div>
              <dd class="phone-dd">
                {#if settings.streamerMode}
                  <span class="phone-masked-static">{formatMaskedPhone(info.phone, "hidden", false)}</span>
                {:else if settings.hidePhoneMode === "off"}
                  <span>+{info.phone}</span>
                {:else}
                  <button
                    type="button"
                    class="phone-toggle-btn"
                    class:blurred={settings.hidePhoneMode === "spoiler" && !phoneRevealed}
                    title={phoneRevealed ? "Скрыть номер" : "Показать номер"}
                    aria-label={phoneRevealed ? "Скрыть номер телефона" : "Показать номер телефона"}
                    onclick={() => (phoneRevealed = !phoneRevealed)}
                  >{formatMaskedPhone(info.phone, settings.hidePhoneMode, phoneRevealed)}</button>
                {/if}
                {#if phoneRegion}
                  <span
                    class="phone-region-pill"
                    title="Приблизительный регион по коду страны (E.164)"
                  >{phoneRegion.flag} {phoneRegion.country} · ~{phoneRegion.callingCode}</span>
                {/if}
              </dd>
              <dt>Телефон</dt>
            </div>
          </div>
        {/if}
        {#if info.username}
          <div class="row">
            <span class="ico"><Icon name="at" size={18} /></span>
            <div>
              <dd class="username-dd">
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
                <button
                  type="button"
                  class="qr-inline-btn"
                  title="QR-код профиля"
                  aria-label="Показать QR-код профиля"
                  onclick={() => (qrModalOpen = true)}
                  use:squish
                >
                  <Icon name="command" size={14} />
                  QR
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
            <span class="ico"><Icon name="info" size={18} /></span>
            <div><dd class="about">{stripZalgo(info.about)}</dd><dt>{isGroupLike ? "Описание" : "О себе"}</dt></div>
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
                <dt>Активность в общих чатах</dt>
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
        <div class="row">
          <span class="ico"><Icon name="info" size={18} /></span>
          <div>
            <dd class="id-chips">
              <button
                type="button"
                class="link copy-field"
                onclick={() => void copyInfoValue(rawId, "id")}
              >{rawId}<Icon name={copiedField === "id" ? "check-circle" : "copy"} size={13} tone="solid" /></button>
              {#if idPair.botApiId}
                <button
                  type="button"
                  class="link copy-field"
                  title="Bot API ID"
                  onclick={() => void copyInfoValue(idPair.botApiId!, "botId")}
                >{idPair.botApiId}<Icon name={copiedField === "botId" ? "check-circle" : "copy"} size={13} tone="solid" /></button>
              {/if}
            </dd>
            <dt>{idPair.botApiId ? "Telegram ID / Bot API ID" : "Telegram ID"}</dt>
          </div>
        </div>
        {#if regEstimate}
          <div class="row">
            <span class="ico"><Icon name="calendar" size={18} /></span>
            <div><dd>{regEstimate}</dd><dt>Регистрация (прибл.)</dt></div>
          </div>
        {/if}
        {#each pluginProfileRows as row, idx (`${row.label}:${idx}`)}
          <div class="row">
            <span class="ico"><Icon name="puzzle" size={18} /></span>
            <div>
              <dd>
                {#if row.copyValue}
                  <button
                    type="button"
                    class="link copy-field"
                    onclick={async () => {
                      const gen = generation;
                      const targetPeer = peerId;
                      const job = startAccountJob(accountSlot);
                      const ok = await pluginEngine.verifyPluginCopy(row.pluginId, row.copyValue!);
                      if (
                        !ok ||
                        !panelEl?.isConnected ||
                        gen !== generation ||
                        peerId !== targetPeer ||
                        !accountJobIsCurrent(job)
                      ) {
                        return;
                      }
                      await copyInfoValue(row.copyValue!, `plugin-${idx}`);
                    }}
                  ><span>{row.value}</span><Icon name={copiedField === `plugin-${idx}` ? "check-circle" : "copy"} size={13} tone="solid" /></button>
                {:else}
                  {row.value}
                {/if}
              </dd>
              <dt>{row.label}</dt>
            </div>
          </div>
        {/each}
      </dl>
    {/if}

    {#if info.technical}
      <div class="card members-card">
        <button type="button" class="members-toggle" aria-expanded={technicalOpen} onclick={() => (technicalOpen = !technicalOpen)}>
          <span class="ico"><Icon name="code" size={18} /></span>
          <span class="members-title">Технические данные</span>
          <span class="members-chev">{technicalOpen ? "Скрыть" : "Показать"}</span>
        </button>
        {#if technicalOpen}
          {@const json = technicalJson(info, info.technical)}
          {@const idPairSummary = extractPeerIdPair(info.id, info.kind)}
          {@const summaryText = [
            `Имя: ${info.title}`,
            `Тип: ${info.technical.peerType}`,
            `ID: ${info.technical.rawId ?? idPairSummary.rawId}`,
            idPairSummary.botApiId ? `Bot API ID: ${idPairSummary.botApiId}` : "",
            info.username ? `Username: @${info.username}` : "",
            info.members ? `Участников: ${info.members}${info.online ? ` (онлайн: ${info.online})` : ""}` : "",
            info.technical.flags.length > 0 ? `Флаги: ${info.technical.flags.join(", ")}` : "",
            !isGroupLike ? (() => { const est = estimateAccountRegistration(info.id); return est ? `Оценка регистрации по ID: ${est}` : ""; })() : "",
          ].filter(Boolean).join("\n")}
          <div class="members-body">
            <pre class="technical-json">{json}</pre>
            <div class="tech-copy-row">
              <button type="button" class="link" onclick={() => void copyInfoValue(summaryText, "inspector")}>
                {copiedField === "inspector" ? "Сводка скопирована" : "Копировать сводку"}
              </button>
              <button type="button" class="link" onclick={() => void copyInfoValue(json, "technical")}>
                {copiedField === "technical" ? "Скопировано" : "Копировать JSON"}
              </button>
            </div>
          </div>
        {/if}
      </div>
    {/if}

    {#if info.technical?.peerType === "channel" && info.technical.flags.some((flag) => flag === "creator" || flag === "restrictMembers")}
      {#key `${accountSlot}:${info.id}`}
        <RestrictionsPanel slot={accountSlot} peerId={info.id} />
      {/key}
    {/if}

    {#if isGroupLike && info.technical?.flags.includes("manageWelcomeMessages")}
      {#key `${accountSlot}:${info.id}`}
        <WelcomeTemplatesPanel slot={accountSlot} peerId={info.id} />
      {/key}
    {/if}

    {#if info.kind === "group"}
      <div class="card members-card">
        <button
          type="button"
          class="members-toggle"
          aria-expanded={membersOpen}
          onclick={() => void toggleGroupMembers()}
        >
          <span class="ico"><Icon name="users" size={18} /></span>
          <span class="members-title">
            Участники{info.members != null ? ` (${formatCount(info.members)})` : ""}
          </span>
          <span class="members-chev">{membersOpen ? "Скрыть" : "Показать"}</span>
        </button>
        {#if membersOpen}
          <div class="members-body">
            {#if membersLoading}
              <p class="dim small">Загрузка…</p>
            {:else if membersError}
              <p class="error small" role="alert">{membersError}</p>
            {:else if members.length === 0}
              <p class="dim small">Список участников скрыт или пуст</p>
            {:else}
              <ul class="members-list">
                {#each members as member (member.id)}
                  {@const rawName = `${member.firstName} ${member.lastName}`.trim() || (member.username ? `@${member.username}` : `ID ${member.id}`)}
                  {@const displayName = sanitizeDisplayLabel(rawName)}
                  {@const cleanHandle = member.username ? sanitizeDisplayLabel(member.username) : ""}
                  <li>
                    <button
                      type="button"
                      class="member-row-btn"
                      onclick={() => onopenchat?.({ id: member.id })}
                    >
                      <span class="member-name">{displayName}</span>
                      {#if cleanHandle}
                        <span class="member-handle">@{cleanHandle}</span>
                      {/if}
                    </button>
                  </li>
                {/each}
              </ul>
            {/if}
          </div>
        {/if}
      </div>
    {/if}

    {#if tabs.length}
      <div
        class="tabs"
        class:dragging={tabsDragging}
        class:fade-left={tabsFadeLeft}
        class:fade-right={tabsFadeRight}
        role="tablist"
        aria-label="Вложения чата"
        tabindex="-1"
        bind:this={tabsEl}
        {@attach sidewaysWheel}
        {@attach dragTabs}
      >
        <div class="tab-pill" bind:this={pillEl} aria-hidden="true"></div>
        {#each tabs as tab, idx (tab.kind)}
          <button
            type="button"
            role="tab"
            aria-selected={active === tab.kind}
            tabindex={active === tab.kind || (!active && idx === 0) ? 0 : -1}
            class:on={active === tab.kind}
            onclick={(event) => {
              select(tab.kind);
              scrollTabIntoView(event.currentTarget);
            }}
            onkeydown={(event) => {
              if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
              event.preventDefault();
              const nextIdx =
                event.key === "Home"
                  ? 0
                  : event.key === "End"
                    ? tabs.length - 1
                    : (idx + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
              const nextTab = tabs[nextIdx];
              if (!nextTab) return;
              select(nextTab.kind);
              const btn = tabsEl?.querySelectorAll<HTMLElement>('[role="tab"]')[nextIdx];
              if (btn) {
                btn.focus();
                scrollTabIntoView(btn);
              }
            }}
          >
            <Icon name={TAB_ICONS[tab.kind]} size={15} tone="solid" />
            {tab.label} <span class="count">{formatCount(tab.count)}</span>
          </button>
        {/each}
      </div>

      <div class="content">
        {#if active === "media"}
          <div class="grid">
            {#each current.items as message (message.id)}
              <div class="cell">
                <MessageImage {message} slot={accountSlot} cover targetWidth={128} onopen={() => (viewer = message)} />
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
                  disabled={message.exportProtected || saved[message.id] === "Сохранение…"}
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
                      {message.exportProtected ? "Файл защищён от сохранения" : saved[message.id] ?? `${formatFileSize(message.fileSize)} · ${formatDay(message.date)}`}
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
        {#if active === "media" && current.items.length >= mediaLimit && !current.done}
          <button class="retry" onclick={() => { mediaLimit += MEDIA_GRID_CAP; void loadMore("media"); }}>Показать ещё</button>
        {:else if !current.done && !current.error}
          <div class="sentinel" bind:this={sentinel}></div>
        {/if}
      </div>
    {/if}
  {/if}
</aside>

<div class="info-overlays-anchor"><div class="info-overlays-portal" use:portalToOverlays>
{#if signedGiftOpen && accountSlot && info?.id === peerId && info.kind === "user"}
  {#key `${accountSlot}:${peerId}`}
    <SignedGiftModal slot={accountSlot} recipientId={peerId} recipientName={info.title} onclose={() => (signedGiftOpen = false)} />
  {/key}
{/if}

{#if avatarViewerUrl}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <div
    class="viewer"
    bind:this={avatarViewerEl}
    onkeydown={trapAvatarViewerTab}
    onclick={closeAvatarViewer}
    role="dialog"
    aria-modal="true"
    aria-label={`Фотография профиля: ${avatarViewerTitle}`}
    tabindex="-1"
  >
    <button
      type="button"
      class="viewer-backdrop"
      tabindex="-1"
      aria-hidden="true"
      in:viewerBackdropTransition|global
      out:viewerBackdropTransition|global={{ exit: true }}
      onintrostart={() => {
        avatarViewerEl?.classList.remove("closing");
        avatarViewerEl?.removeAttribute("inert");
      }}
      onoutrostart={() => {
        avatarViewerEl?.classList.add("closing");
        avatarViewerEl?.setAttribute("inert", "");
      }}
    ></button>
    <div
      class="viewer-bar"
      in:viewerChromeTransition|global={{ y: -8 }}
      out:viewerChromeTransition|global={{ y: -6, exit: true }}
    >
      <button
        type="button"
        class="viewer-close"
        onclick={(event) => {
          event.stopPropagation();
          closeAvatarViewer();
        }}
        aria-label="Закрыть"
      ><Icon name="close" size={18} tone="solid" /></button>
    </div>
    <!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -->
    <div
      class="stage"
      onclick={(event) => event.stopPropagation()}
      in:viewerMediaTransition|global
      out:viewerMediaTransition|global={{ exit: true }}
    >
      <img src={avatarViewerUrl} alt={avatarViewerTitle} class="avatar-full-img" />
    </div>
  </div>
{/if}

{#if viewer}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <div
    class="viewer"
    bind:this={viewerEl}
    onkeydown={trapViewerTab}
    onclick={() => {
      viewerEl?.querySelector("video")?.pause();
      viewer = null;
    }}
    role="dialog"
    aria-modal="true"
    aria-label="Просмотр"
    tabindex="-1"
  >
    <button
      type="button"
      class="viewer-backdrop"
      tabindex="-1"
      aria-hidden="true"
      in:viewerBackdropTransition|global
      out:viewerBackdropTransition|global={{ exit: true }}
      onintrostart={() => {
        viewerEl?.classList.remove("closing");
        viewerEl?.removeAttribute("inert");
      }}
      onoutrostart={() => {
        viewerEl?.querySelector("video")?.pause();
        viewerEl?.classList.add("closing");
        viewerEl?.setAttribute("inert", "");
      }}
    ></button>
    <div
      class="viewer-bar"
      in:viewerChromeTransition|global={{ y: -8 }}
      out:viewerChromeTransition|global={{ y: -6, exit: true }}
    >
      <button
        type="button"
        class="viewer-close"
        onclick={(event) => {
          event.stopPropagation();
          viewerEl?.querySelector("video")?.pause();
          viewer = null;
        }}
        aria-label="Закрыть"
      ><Icon name="close" size={18} tone="solid" /></button>
      {#if viewer.playable && !viewer.exportProtected}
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
    <div
      class="stage"
      onclick={(event) => event.stopPropagation()}
      in:viewerMediaTransition|global
      out:viewerMediaTransition|global={{ exit: true }}
    >
      {#if viewerVideo && full}
        <!-- svelte-ignore a11y_media_has_caption -->
        <video
          src={full}
          controls
          controlsList={viewer.exportProtected ? "nodownload" : undefined}
          disablePictureInPicture={viewer.exportProtected ? true : undefined}
          autoplay
          use:videoLifecycle
          oncontextmenu={(e) => { if (viewer?.exportProtected) e.preventDefault(); }}
          ondragstart={(e) => { if (viewer?.exportProtected) e.preventDefault(); }}
        ></video>
      {:else if full && !viewerVideo}
        <img
          src={full}
          alt=""
          decoding="async"
          draggable={viewer.exportProtected ? false : undefined}
          oncontextmenu={(e) => { if (viewer?.exportProtected) e.preventDefault(); }}
          ondragstart={(e) => { if (viewer?.exportProtected) e.preventDefault(); }}
        />
      {:else if viewer.playable && !viewerError}
        <Progress done={viewerBytes} total={viewer.fileSize} size={84} />
      {:else if thumb}
        <img
          src={thumb}
          alt=""
          decoding="async"
          draggable={viewer.exportProtected ? false : undefined}
          oncontextmenu={(e) => { if (viewer?.exportProtected) e.preventDefault(); }}
          ondragstart={(e) => { if (viewer?.exportProtected) e.preventDefault(); }}
        />
      {:else if !viewerError}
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
      class="confirm-box glass-panel-static"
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

{#if qrModalOpen && info?.username}
  <QrProfileModal
    username={info.username}
    displayTitle={info.title}
    onclose={() => (qrModalOpen = false)}
  />
{/if}
</div></div>

<style>
  .info-overlays-anchor,
  .info-overlays-portal {
    display: contents;
  }

  .backdrop {
    position: absolute;
    inset: 0;
    z-index: calc(var(--z-panel, 25) - 1);
    background: var(--scrim);
    animation: info-backdrop-in 180ms ease both;
  }

  .panel {
    --info-gutter: 12px;
    position: absolute;
    inset: 0 0 0 auto;
    z-index: var(--z-panel, 25);
    width: min(360px, 100%);
    display: flex;
    flex-direction: column;
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  .panel > * {
    flex: none;
  }

  .panel:not(.docked) {
    margin: 8px 8px 8px 0;
    max-width: calc(100% - 16px);
    background: var(--glass-bg-elevated);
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
    position: sticky;
    top: 0;
    z-index: 4;
    isolation: isolate;
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 52px;
    padding: 8px 8px 8px 16px;
    font-weight: 600;
    background: var(--glass-bg-elevated, var(--bg-raised));
    border-bottom: 1px solid var(--hairline);
    backdrop-filter: var(--glass-blur);
    -webkit-backdrop-filter: var(--glass-blur);
  }

  :global(:root[data-theme="light"]) header {
    background: color-mix(in srgb, var(--glass-panel-solid, #f6f8fb) 92%, transparent);
  }

  .panel.docked header,
  :global(:root[data-eco="true"]) header,
  :global(:root[data-hq="false"]) header {
    background: var(--glass-panel-solid, var(--bg-raised));
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }

  header .sheet-close-btn {
    margin-left: auto;
  }

  .hero {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    min-width: 0;
    overflow: hidden;
    margin: 4px var(--info-gutter) 10px;
    padding: 14px 12px 16px;
    border-radius: var(--radius-card, 22px);
    background:
      radial-gradient(190px 120px at 50% 28%, color-mix(in srgb, var(--profile-tint, var(--hero-tint, var(--accent))) 18%, transparent), transparent 72%),
      var(--bg-input);
    border: 1px solid var(--contour-edge);
    text-align: center;
  }

  .hero-avatar-bloom {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    animation: profile-avatar-bloom 220ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  @keyframes profile-avatar-bloom {
    from {
      opacity: 0;
      transform: scale(0.9) translateY(6px);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  :global(:root[data-eco="true"]) .hero-avatar-bloom {
    animation: none;
  }

  .profile-name {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: center;
    gap: 6px;
    max-width: 100%;
    margin-top: 10px;
  }

  .hero-id-pill,
  .copy-field {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }

  .copy-field {
    max-width: 100%;
  }

  .copy-field > span {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .hero-id-pill {
    flex-shrink: 0;
    padding: 2px 7px;
    border-radius: 999px;
    border: 1px solid color-mix(in srgb, var(--contour-edge) 75%, transparent);
    background: color-mix(in srgb, var(--text) 7%, transparent);
    color: var(--text-dim);
    font: inherit;
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    font-variant-numeric: tabular-nums;
    letter-spacing: 0.01em;
    line-height: 1.3;
    white-space: nowrap;
    cursor: pointer;
    transition: background-color 140ms ease, color 140ms ease, border-color 140ms ease;
  }

  .hero-id-pill:hover {
    color: var(--text);
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    border-color: color-mix(in srgb, var(--accent) 36%, transparent);
  }

  .hero-id-pill:focus-visible {
    outline: 2px solid color-mix(in srgb, var(--accent) 65%, transparent);
    outline-offset: 2px;
  }

  h2 {
    max-width: 100%;
    min-width: 0;
    margin: 0;
    font-size: calc(19px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    overflow-wrap: anywhere;
    unicode-bidi: isolate;
  }

  p {
    margin: 0;
  }

  p.dim {
    max-width: 100%;
    overflow-wrap: anywhere;
    unicode-bidi: isolate;
  }

  .loading,
  .error {
    padding: 16px;
  }

  .error.small {
    padding: 4px var(--info-gutter) 8px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  .retry {
    margin-top: var(--space-2);
    padding: 6px 14px;
    border: 1px solid var(--field-border);
    border-radius: var(--radius-control, 12px);
    background: var(--field-bg);
    box-shadow: var(--field-inset);
    color: var(--accent);
    font-size: var(--fs-sm);
    transition: background 150ms ease, border-color 150ms ease;
  }

  .retry:hover {
    background: var(--bg-hover);
    border-color: color-mix(in srgb, var(--accent) 42%, var(--field-border));
  }

  .error.small .retry {
    font-size: var(--fs-xs);
  }

  .center {
    padding: var(--space-3) var(--space-4);
    text-align: center;
  }

  .mute-card {
    margin: 0 var(--info-gutter) 10px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid var(--contour-edge);
    background: var(--bg-input);
    overflow: hidden;
  }

  .mute-switch-row {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 9px 16px;
    border: 0;
    border-radius: 0;
    background: transparent;
    color: var(--text);
    text-align: left;
    cursor: pointer;
    transition: background-color 140ms ease;
  }

  .mute-switch-row:hover:not(:disabled) {
    background: var(--bg-hover);
  }

  .mute-switch-row:disabled {
    opacity: 0.6;
    cursor: default;
  }

  .mute-switch-row .ico {
    color: var(--accent);
  }

  .mute-switch-row .ico.muted-off {
    color: var(--text-dim);
  }

  .mute-switch-copy {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }

  .mute-switch-title {
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    color: var(--text);
  }

  .mute-switch-sub {
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }

  .mute-pill-track {
    position: relative;
    flex: none;
    width: 36px;
    height: 20px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--text) 16%, transparent);
    border: 1px solid var(--contour-edge);
    transition: background-color 160ms ease, border-color 160ms ease;
  }

  .mute-pill-track.on {
    background: var(--accent);
    border-color: transparent;
  }

  .mute-pill-thumb {
    position: absolute;
    top: 2px;
    left: 2px;
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: #fff;
    box-shadow: 0 1px 3px rgb(0 0 0 / 28%);
    transition: transform 180ms cubic-bezier(0.22, 1, 0.36, 1);
  }

  .mute-pill-track.on .mute-pill-thumb {
    transform: translateX(16px);
  }

  .actions {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--space-2);
    padding: 0 var(--info-gutter) 12px;
  }

  .tile {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 5px;
    min-width: 0;
    padding: 9px var(--space-2);
    border-radius: var(--radius-control, 12px);
    border: 1px solid var(--field-border);
    background: var(--field-bg);
    box-shadow: var(--field-inset);
    color: var(--accent);
    font-size: var(--fs-xs);
    font-weight: 500;
    transition: background 150ms ease, border-color 150ms ease;
  }

  .tile:last-child:nth-child(odd) {
    grid-column: 1 / -1;
  }

  .tile:hover {
    background: var(--bg-hover);
    border-color: color-mix(in srgb, var(--accent) 42%, var(--field-border));
  }

  .tile span {
    color: var(--text);
    text-align: center;
  }

  .card {
    margin: 0 var(--info-gutter) 12px;
    padding: 4px 0;
    border-radius: var(--radius-control, 12px);
    border: 1px solid var(--contour-edge);
    background: var(--bg-input);
  }

  .panel.accent-bg {
    background:
      radial-gradient(280px 180px at 50% 0%, color-mix(in srgb, var(--profile-tint, var(--accent)) 22%, transparent), transparent 72%),
      linear-gradient(180deg, color-mix(in srgb, var(--profile-tint, var(--accent)) 8%, var(--glass-bg-panel)) 0%, var(--glass-panel-solid) 68%);
  }

  .panel.accent-bg .card,
  .panel.accent-bg .mute-card,
  .panel.accent-bg .tile {
    background: color-mix(in srgb, var(--profile-tint, var(--accent)) 7%, var(--bg-input));
  }

  @media (prefers-reduced-transparency: reduce) {
    .panel:not(.docked),
    .panel.accent-bg {
      background: var(--glass-panel-solid);
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }

    header,
    :global(:root[data-theme="light"]) header {
      background: var(--glass-panel-solid, var(--bg-raised));
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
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

  .phone-dd {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }

  .phone-region-pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    border-radius: 999px;
    border: 1px solid var(--contour-edge);
    background: var(--field-bg);
    color: var(--text-dim);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    line-height: 1.3;
    white-space: nowrap;
  }

  .tech-copy-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
  }

  .technical-json {
    margin: 0 0 8px;
    padding: 8px;
    border: 1px solid var(--contour-edge);
    border-radius: var(--radius-control, 12px);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .ico {
    flex: none;
    width: 32px;
    height: 32px;
    box-sizing: border-box;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: var(--radius-sm, 10px);
    background: transparent;
    border: none;
    box-shadow: none;
    color: var(--text-dim);
    transition: background-color 150ms ease, color 150ms ease;
  }

  .row:hover .ico,
  .item:hover .ico {
    background: var(--hover-quiet, color-mix(in srgb, var(--text) 7%, transparent));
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

  .id-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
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

  .phone-toggle-btn {
    padding: 0;
    background: none;
    border: none;
    color: inherit;
    font: inherit;
    font-variant-numeric: tabular-nums;
    cursor: pointer;
    text-align: left;
    transition: filter 180ms ease;
  }

  .phone-toggle-btn.blurred {
    filter: blur(4px);
  }

  .members-card {
    padding-top: 4px;
    padding-bottom: 4px;
  }

  .members-toggle {
    display: flex;
    align-items: center;
    gap: 14px;
    width: 100%;
    padding: 10px 16px;
    background: none;
    border: none;
    color: inherit;
    font: inherit;
    cursor: pointer;
    text-align: left;
  }

  .members-title {
    flex: 1;
    min-width: 0;
    font-weight: 500;
  }

  .members-chev {
    flex: none;
    color: var(--accent);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  .members-body {
    padding: 4px 16px 8px 62px;
  }

  .members-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-height: 260px;
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  .member-row-btn {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    width: 100%;
    padding: 5px 0;
    border-radius: 8px;
    border: none;
    background: transparent;
    color: inherit;
    font: inherit;
    cursor: pointer;
    text-align: left;
  }

  .member-row-btn:hover {
    background: color-mix(in srgb, var(--accent) 12%, transparent);
  }

  .member-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .member-handle {
    flex: 0 1 auto;
    min-width: 0;
    max-width: 45%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text-dim);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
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
    gap: var(--space-1);
    padding: 6px var(--space-3);
    overflow-x: auto;
    border-bottom: 1px solid var(--hairline);
    background: transparent;
    color: var(--text);
    scrollbar-width: none;
    user-select: none;
    -webkit-user-select: none;
    scroll-behavior: auto;
    cursor: grab;
  }

  .tabs.dragging {
    cursor: grabbing;
  }

  .tabs.fade-right:not(.fade-left) {
    -webkit-mask-image: linear-gradient(to right, #000 0%, #000 calc(100% - 22px), transparent 100%);
    mask-image: linear-gradient(to right, #000 0%, #000 calc(100% - 22px), transparent 100%);
  }

  .tabs.fade-left:not(.fade-right) {
    -webkit-mask-image: linear-gradient(to right, transparent 0%, #000 22px, #000 100%);
    mask-image: linear-gradient(to right, transparent 0%, #000 22px, #000 100%);
  }

  .tabs.fade-left.fade-right {
    -webkit-mask-image: linear-gradient(to right, transparent 0%, #000 22px, #000 calc(100% - 22px), transparent 100%);
    mask-image: linear-gradient(to right, transparent 0%, #000 22px, #000 calc(100% - 22px), transparent 100%);
  }

  .tabs::-webkit-scrollbar {
    display: none;
  }

  .tab-pill {
    position: absolute;
    top: 0;
    left: 0;
    z-index: 0;
    box-sizing: border-box;
    pointer-events: none;
    opacity: 0;
    border-radius: var(--radius-pill, 9999px);
    background: color-mix(in srgb, var(--accent) 16%, var(--field-bg, var(--bg-input, var(--bg-raised))));
    border: 1px solid color-mix(in srgb, var(--accent) 44%, var(--contour-edge));
  }

  .tabs button {
    position: relative;
    z-index: 1;
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 7px 12px;
    border: none;
    border-radius: var(--radius-pill, 9999px);
    background: transparent;
    color: var(--text-dim);
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: inherit;
    transition: color 140ms ease;
  }

  .tabs button:hover {
    color: var(--text);
  }

  .tabs button.on {
    color: var(--accent);
  }

  .hero-avatar-trigger {
    padding: 0;
    border: 0;
    background: transparent;
    color: inherit;
    cursor: zoom-in;
    transition: transform 160ms cubic-bezier(0.22, 1, 0.36, 1);
  }

  .hero-avatar-trigger:hover:not(:disabled) {
    transform: scale(1.03);
  }

  .hero-avatar-trigger:disabled {
    cursor: default;
  }

  .hero-avatar-trigger:focus-visible {
    outline: 2px solid var(--focus-ring, var(--accent));
    outline-offset: 4px;
  }

  .avatar-full-img {
    max-width: min(88vw, 720px);
    max-height: 82vh;
    border-radius: 16px;
    object-fit: contain;
    box-shadow: 0 24px 64px rgb(0 0 0 / 55%);
  }

  .count {
    opacity: 0.72;
  }

  .grid {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 4px;
    padding: var(--info-gutter);
  }

  .cell {
    aspect-ratio: 1;
    min-width: 0;
    border-radius: 8px;
    overflow: hidden;
    background: var(--bg-input);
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
    color: var(--text);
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
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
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
  }

  .viewer:global(.closing) {
    pointer-events: none;
  }

  .viewer-backdrop {
    position: absolute;
    inset: 0;
    z-index: -1;
    border: none;
    border-radius: 0;
    background: rgb(6 10 18 / 68%);
    backdrop-filter: blur(22px) saturate(1.26);
    -webkit-backdrop-filter: blur(22px) saturate(1.26);
    cursor: zoom-out;
  }

  :global(:root[data-theme="light"]) .viewer-backdrop {
    background: rgb(10 14 24 / 56%);
  }

  :global(:root[data-hq="false"]) .viewer-backdrop,
  :global(:root[data-eco="true"]) .viewer-backdrop {
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
    background: rgb(6 10 18 / 88%);
  }

  @media (prefers-reduced-transparency: reduce) {
    .viewer-backdrop {
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
      background: rgb(6 10 18 / 88%);
    }
  }

  .viewer-bar {
    position: relative;
    z-index: 2;
    flex: none;
    display: flex;
    justify-content: space-between;
    padding: 10px 12px;
  }

  .viewer-bar button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 8px 14px;
    border-radius: var(--radius-control, 12px);
    background: rgb(255 255 255 / 12%);
    color: #fff;
  }

  .viewer-bar button.viewer-close {
    width: 36px;
    height: 36px;
    padding: 0;
    border-radius: var(--radius-pill, 9999px);
  }

  .stage {
    position: relative;
    z-index: 1;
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
    margin: 0 var(--info-gutter) 12px;
  }

  .warning-badge {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
    padding: 9px 12px;
    border-radius: var(--radius-control, 12px);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    line-height: 1.35;
    border: 1px solid color-mix(in srgb, var(--danger, #e5484d) 35%, transparent);
    background: color-mix(in srgb, var(--danger, #e5484d) 12%, transparent);
    color: var(--danger, #e5484d);
  }

  .warning-badge.registry {
    border-color: var(--warning-border);
    background: var(--warning-bg);
    color: var(--warning-fg);
  }

  .warning-badge.registry .warning-text {
    font-weight: 600;
  }

  .warning-link {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: inherit;
    text-decoration: underline;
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
    z-index: var(--z-confirm, 79);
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
    overscroll-behavior: contain;
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 20px 24px;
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
    border: 1px solid var(--contour-edge);
    border-radius: var(--radius-control, 12px);
    background: var(--bg-input);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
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

  :global(:root[data-reduced-motion="true"]) .backdrop,
  :global(:root[data-reduced-motion="true"]) .panel:not(.docked),
  :global(:root[data-reduced-motion="true"]) .hero-avatar-bloom {
    animation: none;
  }

  :global(:root[data-reduced-motion="true"]) .retry,
  :global(:root[data-reduced-motion="true"]) .tile,
  :global(:root[data-reduced-motion="true"]) .ico,
  :global(:root[data-reduced-motion="true"]) .hero-id-pill,
  :global(:root[data-reduced-motion="true"]) .phone-toggle-btn {
    transition: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .backdrop,
    .panel:not(.docked),
    .hero-avatar-bloom {
      animation: none;
    }

    .retry,
    .tile,
    .ico,
    .hero-id-pill,
    .phone-toggle-btn {
      transition: none;
    }
  }

  :global(:root[data-reduced-motion="true"]) .retry,
  :global(:root[data-reduced-motion="true"]) .tile,
  :global(:root[data-reduced-motion="true"]) .ico,
  :global(:root[data-reduced-motion="true"]) .hero-id-pill,
  :global(:root[data-reduced-motion="true"]) .phone-toggle-btn,
  :global(:root[data-reduced-motion="true"]) .mute-switch-row,
  :global(:root[data-reduced-motion="true"]) .mute-pill-track,
  :global(:root[data-reduced-motion="true"]) .mute-pill-thumb {
    transition: none;
  }

  :global(:root[data-reduced-motion="true"]) .panel:not(.docked),
  :global(:root[data-reduced-motion="true"]) .hero-avatar-bloom {
    animation: none;
  }

  .username-dd {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .qr-inline-btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    min-height: 22px;
    padding: 2px 8px;
    border-radius: 999px;
    border: 1px solid var(--contour-edge, rgba(255, 255, 255, 0.14));
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    color: var(--accent);
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    cursor: pointer;
    transition: background-color 140ms ease, border-color 140ms ease;
  }

  .qr-inline-btn:hover {
    background: color-mix(in srgb, var(--accent) 24%, transparent);
    border-color: var(--accent);
  }
</style>
