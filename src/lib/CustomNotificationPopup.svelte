<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import { listen } from "@tauri-apps/api/event";
  import {
    api,
    describeError,
    type CustomNotificationItem,
    type CustomNotificationSnapshot,
  } from "./ipc";
  import { applyTheme, savedTheme } from "./theme";
  import {
    NOTIFY_SOUND_PRESETS,
    playCustomNotifySound,
    type NotifySoundPreset,
  } from "./notifySound";
  import { settings } from "./settings.svelte";
  import Icon from "./Icon.svelte";

  const AUTO_DISMISS_MS = 6500;
  const SETTINGS_STORAGE_KEY = "project_alpha.settings";

  type CardTimer = {
    remainingMs: number;
    startedAt: number | null;
    timeout: ReturnType<typeof setTimeout> | null;
  };

  let items = $state<CustomNotificationItem[]>([]);
  let hoveredId = $state<string | null>(null);
  let focusedId = $state<string | null>(null);
  let replyingId = $state<string | null>(null);
  let replyText = $state("");
  let replyError = $state<string | null>(null);
  let sendingReplyId = $state<string | null>(null);
  let markingReadIds = $state<Record<string, boolean>>({});
  let actionErrors = $state<Record<string, string>>({});
  let failedAvatars = $state<Record<string, boolean>>({});
  let viewportEl = $state<HTMLElement | null>(null);
  let replyInputEl = $state<HTMLInputElement | null>(null);
  let replyFormEl = $state<HTMLFormElement | null>(null);

  const seenIds = new Set<string>();
  const timers = new Map<string, CardTimer>();
  let destroyed = false;
  let editorGeneration = 0;
  let snapshotRevision = 0;
  let focusReplyActive = false;
  let lastReportedHeight: number | null = null;

  function readNotifySoundPreset(): NotifySoundPreset {
    try {
      const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as { customNotifySound?: unknown };
        if (
          typeof parsed.customNotifySound === "string" &&
          (NOTIFY_SOUND_PRESETS as readonly string[]).includes(parsed.customNotifySound)
        ) {
          return parsed.customNotifySound as NotifySoundPreset;
        }
      }
    } catch {
      // Fall back to in-memory settings when storage is unavailable or unreadable.
    }
    return settings.customNotifySound;
  }

  function isSafeAvatarUrl(url: string | null | undefined): url is string {
    return typeof url === "string" && url.startsWith("data:image/");
  }

  function initialsFor(title: string): string {
    const words = title.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) return "α";
    const first = [...words[0]][0] ?? "";
    const second = words.length > 1 ? ([...words[1]][0] ?? "") : "";
    const combined = `${first}${second}`.toUpperCase();
    return combined || "α";
  }

  function avatarToneIndex(title: string): number {
    let hash = 0;
    for (let i = 0; i < title.length; i += 1) {
      hash = (hash * 31 + title.charCodeAt(i)) | 0;
    }
    return Math.abs(hash) % 6;
  }

  function visibleAttribution(item: CustomNotificationItem): string | null {
    const attr = item.attribution?.trim() ?? "";
    return attr && attr !== "project_alpha" ? attr : null;
  }

  function splitBody(
    body: string,
    redacted: boolean,
  ): { sender: string | null; text: string } {
    if (redacted || !body) return { sender: null, text: body };
    const sep = body.indexOf(": ");
    if (sep > 0 && sep <= 48) {
      const sender = body.slice(0, sep);
      const rest = body.slice(sep + 2);
      if (
        rest.length > 0 &&
        sender.trim().length > 0 &&
        !sender.includes("\n") &&
        !sender.includes("\r")
      ) {
        return { sender, text: rest };
      }
    }
    return { sender: null, text: body };
  }

  function setFocusReply(active: boolean): void {
    if (focusReplyActive === active) return;
    focusReplyActive = active;
    api.notifyPopupFocusReply(active).catch(() => {});
  }

  function cardHasDomFocus(id: string): boolean {
    const active = document.activeElement;
    if (!active || active === document.body || !viewportEl?.contains(active)) return false;
    const card = active instanceof Element ? active.closest<HTMLElement>(".notify-card") : null;
    return card?.dataset.notifyId === id;
  }

  function clearReplyState(releaseFocus: boolean): void {
    editorGeneration++;
    const prevId = replyingId;
    const wasOnReplyInput = Boolean(replyInputEl && document.activeElement === replyInputEl);
    replyingId = null;
    replyText = "";
    replyError = null;
    sendingReplyId = null;
    if (prevId !== null && focusedId === prevId && (wasOnReplyInput || !cardHasDomFocus(prevId))) {
      focusedId = null;
    }
    if (releaseFocus) setFocusReply(false);
  }

  function clearTimer(id: string): void {
    const timer = timers.get(id);
    if (timer?.timeout !== null && timer?.timeout !== undefined) {
      clearTimeout(timer.timeout);
    }
    timers.delete(id);
  }

  function clearAllTimers(): void {
    for (const timer of timers.values()) {
      if (timer.timeout !== null) clearTimeout(timer.timeout);
    }
    timers.clear();
  }

  function isCardPaused(id: string): boolean {
    return (
      hoveredId === id ||
      focusedId === id ||
      replyingId === id ||
      sendingReplyId === id ||
      Boolean(markingReadIds[id]) ||
      Boolean(actionErrors[id])
    );
  }

  function syncCardTimers(): void {
    if (destroyed) return;
    const activeIds = new Set(items.map((item) => item.id));
    for (const id of [...timers.keys()]) {
      if (!activeIds.has(id)) clearTimer(id);
    }

    const now = Date.now();
    for (const item of items) {
      let timer = timers.get(item.id);
      if (!timer) {
        timer = { remainingMs: AUTO_DISMISS_MS, startedAt: null, timeout: null };
        timers.set(item.id, timer);
      }

      if (isCardPaused(item.id)) {
        if (timer.timeout !== null) {
          clearTimeout(timer.timeout);
          timer.timeout = null;
        }
        if (timer.startedAt !== null) {
          const elapsed = Math.max(0, now - timer.startedAt);
          timer.remainingMs = Math.max(50, timer.remainingMs - elapsed);
          timer.startedAt = null;
        }
      } else if (timer.timeout === null) {
        const cardId = item.id;
        timer.startedAt = now;
        timer.timeout = setTimeout(() => {
          const current = timers.get(cardId);
          if (isCardPaused(cardId) || cardHasDomFocus(cardId)) {
            if (current) {
              current.timeout = null;
              current.startedAt = null;
              current.remainingMs = Math.max(500, current.remainingMs);
            }
            if (cardHasDomFocus(cardId) && focusedId !== cardId) {
              focusedId = cardId;
            }
            return;
          }
          if (current) {
            current.timeout = null;
            current.startedAt = null;
            current.remainingMs = 0;
          }
          dismissCard(cardId);
        }, timer.remainingMs);
      }
    }
  }

  function reportHeight(explicitHeight?: number): void {
    if (destroyed) return;
    let next = 0;
    if (items.length > 0) {
      if (typeof explicitHeight === "number" && Number.isFinite(explicitHeight) && explicitHeight > 0) {
        next = Math.ceil(explicitHeight);
      } else if (viewportEl) {
        const rectH = viewportEl.getBoundingClientRect().height;
        const measured = rectH > 0 ? rectH : viewportEl.offsetHeight;
        next = measured > 0 ? Math.ceil(measured) : 0;
      }
    }
    if (next !== lastReportedHeight) {
      lastReportedHeight = next;
      api.notifyPopupResize(next).catch(() => {});
    }
  }

  function applySnapshot(snapshot: CustomNotificationSnapshot | null | undefined): void {
    if (destroyed || !snapshot || !Array.isArray(snapshot.items)) return;
    const nextItems = snapshot.items;
    let shouldPlaySound = false;

    for (const item of nextItems) {
      if (!seenIds.has(item.id)) {
        seenIds.add(item.id);
        if (!item.silent) shouldPlaySound = true;
      }
    }

    if (seenIds.size > 128) {
      const keep = new Set(nextItems.map((i) => i.id));
      for (const id of [...seenIds]) {
        if (!keep.has(id)) seenIds.delete(id);
      }
    }

    const nextIds = new Set(nextItems.map((item) => item.id));
    if (replyingId !== null) {
      const key = items.find(item => item.id === replyingId)?.replyKey;
      const replacement = nextItems.find(item => item.canReply && !item.redacted &&
        (item.id === replyingId || (key && item.replyKey === key)));
      if (!replacement) {
        clearReplyState(true);
      } else if (replacement.id !== replyingId) {
        replyingId = replacement.id;
        if (sendingReplyId !== null) sendingReplyId = replacement.id;
        void tick().then(() => {
          if (!destroyed && replyingId === replacement.id) replyInputEl?.focus();
        });
      }
    }
    if (hoveredId !== null && !nextIds.has(hoveredId)) {
      hoveredId = null;
    }
    if (focusedId !== null && !nextIds.has(focusedId)) {
      focusedId = null;
    }
    if (Object.keys(markingReadIds).some((id) => !nextIds.has(id))) {
      markingReadIds = Object.fromEntries(
        Object.entries(markingReadIds).filter(([id]) => nextIds.has(id)),
      );
    }
    if (Object.keys(actionErrors).some((id) => !nextIds.has(id))) {
      actionErrors = Object.fromEntries(
        Object.entries(actionErrors).filter(([id]) => nextIds.has(id)),
      );
    }

    items = nextItems;

    if (shouldPlaySound) {
      const preset = readNotifySoundPreset();
      if (preset !== "mute") {
        playCustomNotifySound(preset === "default" ? "pop" : preset);
      }
    }
  }

  function removeCardLocally(id: string): void {
    snapshotRevision++;
    clearTimer(id);
    if (hoveredId === id) hoveredId = null;
    if (focusedId === id) focusedId = null;
    if (markingReadIds[id]) {
      const nextMarking = { ...markingReadIds };
      delete nextMarking[id];
      markingReadIds = nextMarking;
    }
    if (actionErrors[id]) {
      const nextErrors = { ...actionErrors };
      delete nextErrors[id];
      actionErrors = nextErrors;
    }
    items = items.filter((item) => item.id !== id);
  }

  function openCard(id: string): void {
    if (replyingId === id) clearReplyState(true);
    removeCardLocally(id);
    api.notifyPopupAction(id, "open").catch(() => {});
  }

  async function markReadCard(event: MouseEvent, id: string): Promise<void> {
    event.stopPropagation();
    if (markingReadIds[id]) return;
    if (replyingId === id) clearReplyState(true);
    if (actionErrors[id]) {
      const nextErrors = { ...actionErrors };
      delete nextErrors[id];
      actionErrors = nextErrors;
    }
    markingReadIds = { ...markingReadIds, [id]: true };
    try {
      await api.notifyPopupAction(id, "mark_read");
      if (destroyed) return;
      removeCardLocally(id);
    } catch (err) {
      if (destroyed) return;
      if (markingReadIds[id]) {
        const nextMarking = { ...markingReadIds };
        delete nextMarking[id];
        markingReadIds = nextMarking;
      }
      actionErrors = {
        ...actionErrors,
        [id]: describeError(err) || "Не удалось отметить прочитанным",
      };
    }
  }

  function dismissCard(id: string, event?: MouseEvent): void {
    event?.stopPropagation();
    const shouldMoveFocus = Boolean(event) && cardHasDomFocus(id);
    const removedIdx = shouldMoveFocus ? items.findIndex((item) => item.id === id) : -1;
    if (replyingId === id) clearReplyState(true);
    removeCardLocally(id);
    api.notifyPopupAction(id, "dismiss").catch(() => {});
    if (shouldMoveFocus && items.length > 0 && removedIdx >= 0) {
      const nextTargetId = items[Math.min(removedIdx, items.length - 1)]?.id;
      if (nextTargetId) {
        void tick().then(() => {
          if (destroyed) return;
          const nextCard = Array.from(viewportEl?.querySelectorAll<HTMLElement>(".notify-card") ?? []).find(
            (card) => card.dataset.notifyId === nextTargetId,
          );
          nextCard?.querySelector<HTMLButtonElement>(".card-main")?.focus();
        });
      }
    }
  }

  function dismissAll(event: MouseEvent): void {
    event.stopPropagation();
    snapshotRevision++;
    if (replyingId !== null) clearReplyState(true);
    clearAllTimers();
    hoveredId = null;
    focusedId = null;
    markingReadIds = {};
    actionErrors = {};
    items = [];
    api.notifyPopupAction("", "dismiss_all").catch(() => {});
  }

  function openReply(event: MouseEvent, id: string): void {
    event.stopPropagation();
    editorGeneration++;
    if (actionErrors[id]) {
      const nextErrors = { ...actionErrors };
      delete nextErrors[id];
      actionErrors = nextErrors;
    }
    replyingId = id;
    replyText = "";
    replyError = null;
    sendingReplyId = null;
    setFocusReply(true);
    void tick().then(() => {
      if (!destroyed && replyingId === id) {
        replyInputEl?.focus();
      }
    });
  }

  async function submitReply(id: string): Promise<void> {
    if (replyingId !== id || sendingReplyId !== null) return;
    const generation = editorGeneration;
    const trimmed = replyText.trim();
    if (!trimmed) return;
    sendingReplyId = id;
    replyError = null;
    try {
      await api.notifyPopupAction(id, "reply", trimmed);
      if (destroyed) return;
      if (generation === editorGeneration) clearReplyState(true);
      if (replyingId !== id) removeCardLocally(id);
    } catch (err) {
      if (destroyed || generation !== editorGeneration) return;
      sendingReplyId = null;
      replyError = describeError(err) || "Не удалось отправить ответ";
    }
  }

  function onReplyKeydown(event: KeyboardEvent, id: string): void {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void submitReply(id);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      clearReplyState(true);
    }
  }

  function onReplyBlur(event: FocusEvent, id: string): void {
    if (sendingReplyId === id) return;
    const nextTarget = event.relatedTarget as Node | null;
    if (nextTarget && replyFormEl?.contains(nextTarget)) return;
    if (replyingId === id) {
      clearReplyState(true);
    }
  }

  $effect(() => {
    void items;
    void hoveredId;
    void focusedId;
    void replyingId;
    void sendingReplyId;
    void markingReadIds;
    void actionErrors;
    syncCardTimers();
  });

  $effect(() => {
    const count = items.length;
    void replyingId;
    void replyError;
    void actionErrors;
    if (count === 0) {
      reportHeight(0);
      return;
    }
    void tick().then(() => {
      if (!destroyed) reportHeight();
    });
  });

  onMount(() => {
    const prevHtmlBg = document.documentElement.style.background;
    const prevBodyBg = document.body.style.background;
    const prevHtmlOverflow = document.documentElement.style.overflow;
    const prevBodyOverflow = document.body.style.overflow;
    document.documentElement.style.background = "transparent";
    document.body.style.background = "transparent";
    document.documentElement.style.overflow = "hidden";
    document.body.style.overflow = "hidden";

    applyTheme(savedTheme());

    const onStorage = () => {
      applyTheme(savedTheme());
    };
    window.addEventListener("storage", onStorage);

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && viewportEl) {
      observer = new ResizeObserver((entries) => {
        if (destroyed) return;
        if (items.length === 0) {
          reportHeight(0);
          return;
        }
        const entry = entries[0];
        const rectH = viewportEl?.getBoundingClientRect().height ?? 0;
        const boxH = entry?.borderBoxSize?.[0]?.blockSize ?? 0;
        const contentH = entry?.contentRect?.height ?? 0;
        const measured = rectH > 0 ? rectH : boxH > 0 ? boxH : contentH;
        reportHeight(measured);
      });
      observer.observe(viewportEl);
    }

    let unlisten: (() => void) | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    function refresh() {
      const revision = ++snapshotRevision;
      void api.notifyPopupBootstrap().then(snap => {
        if (!destroyed && revision === snapshotRevision) applySnapshot(snap);
      }).catch(() => {});
    }
    // A stalled registration must not block the first frame. A late success
    // requests a fresh snapshot to cover the interval without a listener.
    let fallbackStarted = false;
    function fallback() {
      if (destroyed || fallbackStarted) return;
      fallbackStarted = true;
      refresh();
    }
    const deadline = setTimeout(fallback, 1000);
    async function subscribe(attempt: number) {
      let received = false;
      try {
        const stop = await listen<CustomNotificationSnapshot>("notify-popup:update", (event) => {
          if (destroyed) return;
          received = true;
          clearTimeout(deadline);
          snapshotRevision++;
          applySnapshot(event.payload);
        });
        if (destroyed) return stop();
        unlisten = stop;
        clearTimeout(deadline);
        if (!received) refresh();
      } catch {
        if (destroyed) return;
        clearTimeout(deadline);
        if (!received) fallback();
        if (attempt < 3) retry = setTimeout(() => void subscribe(attempt + 1), 500 * 2 ** attempt);
      }
    }
    void subscribe(0);

    return () => {
      clearTimeout(deadline);
      clearTimeout(retry);
      observer?.disconnect();
      unlisten?.();
      window.removeEventListener("storage", onStorage);
      document.documentElement.style.background = prevHtmlBg;
      document.body.style.background = prevBodyBg;
      document.documentElement.style.overflow = prevHtmlOverflow;
      document.body.style.overflow = prevBodyOverflow;
    };
  });

  onDestroy(() => {
    destroyed = true;
    clearAllTimers();
    if (focusReplyActive) {
      focusReplyActive = false;
      api.notifyPopupFocusReply(false).catch(() => {});
    }
  });
</script>

<section
  class="notify-viewport"
  bind:this={viewportEl}
  aria-label="Уведомления"
>
  {#if items.length > 0}
    <div class="notify-stack">
      {#if items.length > 1}
        <div class="stack-bar">
          <button
            type="button"
            class="dismiss-all-btn"
            onclick={dismissAll}
          >
            Скрыть все
          </button>
        </div>
      {/if}

      {#each items as item (item.id)}
        {@const bodyParts = splitBody(item.body, item.redacted)}
        {@const attribution = visibleAttribution(item)}
        {@const paused = isCardPaused(item.id)}
        {@const markReadPending = Boolean(markingReadIds[item.id])}
        {@const markReadError = actionErrors[item.id] ?? null}
        {@const showAvatarImg = !item.redacted && isSafeAvatarUrl(item.avatarDataUrl) && !failedAvatars[item.id]}
        {@const showFooter = !item.redacted && (item.canReply || item.allowMarkRead)}
        <article
          class="notify-card"
          class:paused
          class:replying={replyingId === item.id}
          data-notify-id={item.id}
          onmouseenter={() => {
            hoveredId = item.id;
          }}
          onmouseleave={() => {
            if (hoveredId === item.id) hoveredId = null;
          }}
          onfocusin={() => {
            focusedId = item.id;
          }}
          onfocusout={(event) => {
            const nextTarget = event.relatedTarget as Node | null;
            if (nextTarget && event.currentTarget.contains(nextTarget)) return;
            if (focusedId === item.id) focusedId = null;
          }}
        >
          <div class="card-row">
            <button
              type="button"
              class="card-main"
              onclick={() => openCard(item.id)}
            >
              {#if item.redacted}
                <div class="avatar avatar-brand" aria-hidden="true">
                  <span>α</span>
                </div>
              {:else if showAvatarImg}
                <img
                  class="avatar avatar-img"
                  src={item.avatarDataUrl}
                  alt=""
                  onerror={() => {
                    failedAvatars = { ...failedAvatars, [item.id]: true };
                  }}
                />
              {:else}
                <div
                  class="avatar avatar-initials avatar-tone-{avatarToneIndex(item.title)}"
                  aria-hidden="true"
                >
                  <span>{initialsFor(item.title)}</span>
                </div>
              {/if}

              <div class="card-content">
                <div class="card-head">
                  <span class="card-title">{item.title}</span>
                  {#if attribution}
                    <span class="card-attribution">{attribution}</span>
                  {/if}
                </div>
                <p class="card-body">
                  {#if bodyParts.sender}
                    <span class="card-sender">{bodyParts.sender}:</span>{" "}{bodyParts.text}
                  {:else}
                    {bodyParts.text}
                  {/if}
                </p>
              </div>
            </button>

            <button
              type="button"
              class="card-close"
              aria-label="Закрыть уведомление"
              title="Закрыть"
              onclick={(event) => dismissCard(item.id, event)}
            >
              <Icon name="close" size={14} strokeWidth={2.1} tone="solid" animate={false} />
            </button>
          </div>

          {#if showFooter}
            {#if replyingId === item.id}
              <form
                class="reply-form"
                bind:this={replyFormEl}
                onsubmit={(event) => {
                  event.preventDefault();
                  void submitReply(item.id);
                }}
              >
                <div class="reply-row">
                  <input
                    bind:this={replyInputEl}
                    type="text"
                    class="reply-input"
                    placeholder="Написать ответ…"
                    aria-label="Написать ответ"
                    disabled={sendingReplyId === item.id}
                    bind:value={replyText}
                    onkeydown={(event) => onReplyKeydown(event, item.id)}
                    onblur={(event) => onReplyBlur(event, item.id)}
                  />
                  <button
                    type="submit"
                    class="reply-send ui-hit-target"
                    aria-label="Отправить ответ"
                    title="Отправить"
                    disabled={sendingReplyId === item.id || !replyText.trim()}
                    onmousedown={(event) => event.preventDefault()}
                  >
                    <Icon name="send" size={14} strokeWidth={2} tone="solid" animate={false} />
                  </button>
                </div>
                {#if replyError}
                  <p class="reply-error" role="alert">{replyError}</p>
                {/if}
              </form>
            {:else}
              <div class="card-actions">
                {#if item.canReply}
                  <button
                    type="button"
                    class="action-pill"
                    onclick={(event) => openReply(event, item.id)}
                  >
                    <Icon name="reply" size={13} strokeWidth={1.9} tone="solid" animate={false} />
                    <span>Ответить</span>
                  </button>
                {/if}
                {#if item.allowMarkRead}
                  <button
                    type="button"
                    class="action-pill"
                    disabled={markReadPending}
                    aria-busy={markReadPending}
                    onclick={(event) => void markReadCard(event, item.id)}
                  >
                    <Icon name="read" size={13} strokeWidth={1.9} tone="solid" animate={false} />
                    <span>{markReadPending ? "Отметка…" : "Прочитать"}</span>
                  </button>
                {/if}
              </div>
              {#if markReadError}
                <div class="action-error-row" role="alert">
                  <span class="action-error-text">{markReadError}</span>
                  <button
                    type="button"
                    class="action-retry ui-hit-target"
                    disabled={markReadPending}
                    onclick={(event) => void markReadCard(event, item.id)}
                  >
                    Повторить
                  </button>
                </div>
              {/if}
            {/if}
          {/if}

          <span
            class="card-progress"
            class:paused
            aria-hidden="true"
          ></span>
        </article>
      {/each}
    </div>
  {/if}
</section>

<style>
  :global(html),
  :global(body) {
    background: transparent !important;
    overflow: hidden;
    margin: 0;
    padding: 0;
  }

  .notify-viewport {
    box-sizing: border-box;
    width: 100%;
    padding: 8px;
    background: transparent;
    user-select: none;
  }

  .notify-stack {
    width: 360px;
    max-width: 100%;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .stack-bar {
    display: flex;
    justify-content: flex-end;
    padding-inline: 2px;
  }

  .dismiss-all-btn {
    appearance: none;
    height: 24px;
    padding: 0 10px;
    border-radius: 999px;
    border: 1px solid rgb(196 220 255 / 16%);
    background: rgb(20 28 40 / 88%);
    color: var(--text-dim, #a6b4c8);
    font-family: inherit;
    font-size: 11.5px;
    font-weight: 500;
    line-height: 1;
    cursor: pointer;
    box-shadow: 0 4px 12px rgb(0 0 0 / 32%);
    transition: background-color 140ms ease, color 140ms ease, border-color 140ms ease;
  }

  .dismiss-all-btn:hover {
    background: rgb(30 42 58 / 94%);
    border-color: rgb(196 220 255 / 26%);
    color: var(--text, #eef3f9);
  }

  :global(:root[data-theme="light"]) .dismiss-all-btn {
    border-color: rgb(15 23 42 / 12%);
    background: rgb(255 255 255 / 92%);
    color: var(--text-dim, #526074);
    box-shadow: 0 4px 12px rgb(15 23 42 / 12%);
  }

  :global(:root[data-theme="light"]) .dismiss-all-btn:hover {
    background: #ffffff;
    border-color: rgb(15 23 42 / 20%);
    color: var(--text, #0f1724);
  }

  .notify-card {
    position: relative;
    overflow: hidden;
    border-radius: 16px;
    border: 1px solid rgb(196 220 255 / 17%);
    background: linear-gradient(165deg, rgb(28 38 54 / 95%) 0%, rgb(17 24 36 / 97%) 100%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 15%),
      0 10px 26px rgb(0 0 0 / 44%),
      0 2px 8px rgb(0 0 0 / 26%);
    color: var(--text, #eef3f9);
    animation: notify-card-in 220ms cubic-bezier(0.16, 1, 0.3, 1) backwards;
    transition: border-color 140ms ease;
  }

  .notify-card:hover,
  .notify-card:focus-within {
    border-color: color-mix(in srgb, var(--accent, #9bc8ff) 36%, rgb(196 220 255 / 24%));
  }

  :global(:root[data-theme="light"]) .notify-card {
    border-color: rgb(15 23 42 / 12%);
    background: linear-gradient(165deg, rgb(255 255 255 / 97%) 0%, rgb(243 247 253 / 98%) 100%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 92%),
      0 10px 24px rgb(15 23 42 / 15%),
      0 2px 6px rgb(15 23 42 / 8%);
    color: var(--text, #0f1724);
  }

  :global(:root[data-theme="light"]) .notify-card:hover,
  :global(:root[data-theme="light"]) .notify-card:focus-within {
    border-color: color-mix(in srgb, var(--accent, #2c558c) 38%, rgb(15 23 42 / 16%));
  }

  @keyframes notify-card-in {
    from {
      opacity: 0;
      transform: translate3d(16px, 0, 0) scale(0.97);
    }
    to {
      opacity: 1;
      transform: translate3d(0, 0, 0) scale(1);
    }
  }

  .card-row {
    position: relative;
    display: flex;
    align-items: flex-start;
  }

  .card-main {
    appearance: none;
    flex: 1 1 auto;
    min-width: 0;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: left;
    display: flex;
    align-items: flex-start;
    gap: 11px;
    padding: 12px 36px 10px 12px;
    cursor: pointer;
    border-radius: 16px;
  }

  .card-main:focus-visible {
    outline: 2px solid var(--focus-ring, var(--accent, #9bc8ff));
    outline-offset: -2px;
  }

  .avatar {
    width: 44px;
    height: 44px;
    border-radius: 50%;
    flex: none;
    display: grid;
    place-items: center;
    overflow: hidden;
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 26%),
      0 2px 6px rgb(0 0 0 / 24%);
  }

  .avatar-img {
    object-fit: cover;
    display: block;
  }

  .avatar-brand {
    background: linear-gradient(
      145deg,
      color-mix(in srgb, var(--accent, #9bc8ff) 78%, #ffffff 22%),
      color-mix(in srgb, var(--accent, #9bc8ff) 74%, #10203a 26%)
    );
    color: var(--accent-text, #0b1626);
    font-size: 20px;
    font-weight: 700;
    line-height: 1;
  }

  .avatar-initials {
    color: #ffffff;
    font-size: 15px;
    font-weight: 700;
    letter-spacing: 0.02em;
    line-height: 1;
  }

  .avatar-tone-0 { background: linear-gradient(145deg, #56a8f5, #2b6cb0); }
  .avatar-tone-1 { background: linear-gradient(145deg, #a78bfa, #6d28d9); }
  .avatar-tone-2 { background: linear-gradient(145deg, #34d399, #059669); }
  .avatar-tone-3 { background: linear-gradient(145deg, #fbbf24, #d97706); }
  .avatar-tone-4 { background: linear-gradient(145deg, #fb7185, #be123c); }
  .avatar-tone-5 { background: linear-gradient(145deg, #38bdf8, #0284c7); }

  .card-content {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
    padding-top: 1px;
  }

  .card-head {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  .card-title {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 13.5px;
    font-weight: 700;
    line-height: 1.28;
    color: var(--text, #eef3f9);
  }

  .card-attribution {
    flex: 0 1 auto;
    max-width: 108px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    padding: 1px 6px;
    border-radius: 999px;
    background: rgb(255 255 255 / 9%);
    color: var(--text-dim, #a6b4c8);
    font-size: 10.5px;
    font-weight: 500;
    line-height: 1.35;
  }

  :global(:root[data-theme="light"]) .card-attribution {
    background: rgb(15 23 42 / 7%);
    color: var(--text-dim, #526074);
  }

  .card-body {
    margin: 0;
    font-size: 12.8px;
    line-height: 1.36;
    color: var(--text-dim, #a6b4c8);
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    word-break: break-word;
  }

  .card-sender {
    color: var(--text, #eef3f9);
    font-weight: 600;
  }

  :global(:root[data-theme="light"]) .card-title,
  :global(:root[data-theme="light"]) .card-sender {
    color: var(--text, #0f1724);
  }

  :global(:root[data-theme="light"]) .card-body {
    color: var(--text-dim, #526074);
  }

  .card-close {
    appearance: none;
    position: absolute;
    top: 8px;
    right: 8px;
    width: 24px;
    height: 24px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: transparent;
    color: var(--text-dim, #a6b4c8);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: background-color 140ms ease, color 140ms ease;
  }

  .card-close:hover {
    background: rgb(255 255 255 / 12%);
    color: var(--text, #eef3f9);
  }

  .card-close:focus-visible {
    outline: 2px solid var(--focus-ring, var(--accent, #9bc8ff));
    outline-offset: 1px;
  }

  :global(:root[data-theme="light"]) .card-close {
    color: var(--text-dim, #526074);
  }

  :global(:root[data-theme="light"]) .card-close:hover {
    background: rgb(15 23 42 / 8%);
    color: var(--text, #0f1724);
  }

  .card-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0 12px 10px 67px;
  }

  .action-pill {
    appearance: none;
    height: 26px;
    padding: 0 10px;
    border-radius: 999px;
    border: 1px solid rgb(196 220 255 / 14%);
    background: rgb(255 255 255 / 7%);
    color: var(--text, #eef3f9);
    font-family: inherit;
    font-size: 12px;
    font-weight: 500;
    line-height: 1;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    cursor: pointer;
    transition: background-color 140ms ease, border-color 140ms ease, transform 110ms ease;
  }

  .action-pill:hover {
    background: color-mix(in srgb, var(--accent, #9bc8ff) 18%, rgb(255 255 255 / 10%));
    border-color: color-mix(in srgb, var(--accent, #9bc8ff) 44%, rgb(255 255 255 / 18%));
  }

  .action-pill:active {
    transform: scale(0.97);
  }

  .action-pill:disabled {
    opacity: 0.56;
    cursor: default;
  }

  .action-pill:focus-visible {
    outline: 2px solid var(--focus-ring, var(--accent, #9bc8ff));
    outline-offset: 1px;
  }

  .action-error-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 0 12px 10px 67px;
    font-size: 11.5px;
    line-height: 1.3;
    color: var(--danger, #ff7878);
  }

  .action-error-text {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .action-retry {
    appearance: none;
    flex: none;
    height: 22px;
    padding: 0 8px;
    border-radius: 999px;
    border: 1px solid color-mix(in srgb, var(--danger, #ff7878) 45%, transparent);
    background: color-mix(in srgb, var(--danger, #ff7878) 14%, transparent);
    color: inherit;
    font-family: inherit;
    font-size: 11px;
    font-weight: 600;
    cursor: pointer;
  }

  .action-retry:focus-visible {
    outline: 2px solid var(--focus-ring, var(--accent, #9bc8ff));
    outline-offset: 1px;
  }

  .action-retry:disabled {
    opacity: 0.5;
    cursor: default;
  }

  :global(:root[data-theme="light"]) .action-pill {
    border-color: rgb(15 23 42 / 11%);
    background: rgb(15 23 42 / 5%);
    color: var(--text, #0f1724);
  }

  :global(:root[data-theme="light"]) .action-pill:hover {
    background: color-mix(in srgb, var(--accent, #2c558c) 12%, rgb(15 23 42 / 5%));
    border-color: color-mix(in srgb, var(--accent, #2c558c) 36%, rgb(15 23 42 / 14%));
  }

  .reply-form {
    padding: 0 12px 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 5px;
  }

  .reply-row {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .reply-input {
    flex: 1 1 auto;
    min-width: 0;
    height: 30px;
    padding: 0 10px;
    border-radius: 10px;
    border: 1px solid rgb(196 220 255 / 20%);
    background: rgb(11 16 25 / 72%);
    color: var(--text, #eef3f9);
    font-family: inherit;
    font-size: 12.5px;
    outline: none;
    user-select: text;
    transition: border-color 140ms ease;
  }

  .reply-input::placeholder {
    color: var(--text-dim, #a6b4c8);
  }

  .reply-input:focus {
    border-color: var(--accent, #9bc8ff);
  }

  :global(:root[data-theme="light"]) .reply-input {
    border-color: rgb(15 23 42 / 15%);
    background: rgb(238 242 247 / 95%);
    color: var(--text, #0f1724);
  }

  :global(:root[data-theme="light"]) .reply-input::placeholder {
    color: var(--text-dim, #526074);
  }

  .reply-send {
    appearance: none;
    width: 30px;
    height: 30px;
    padding: 0;
    flex: none;
    border: 0;
    border-radius: 50%;
    background: var(--accent, #9bc8ff);
    color: var(--accent-text, #0b1626);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: opacity 140ms ease, transform 110ms ease;
  }

  .reply-send:disabled {
    opacity: 0.42;
    cursor: default;
  }

  .reply-send:not(:disabled):active {
    transform: scale(0.95);
  }

  .reply-error {
    margin: 0;
    padding-inline: 2px;
    font-size: 11.5px;
    line-height: 1.3;
    color: var(--danger, #ff7878);
  }

  .card-progress {
    position: absolute;
    left: 12px;
    right: 12px;
    bottom: 0;
    height: 2px;
    border-radius: 2px;
    background: var(--accent, #9bc8ff);
    opacity: 0.72;
    transform-origin: left center;
    pointer-events: none;
    animation: notify-countdown 6500ms linear forwards;
  }

  .card-progress.paused {
    animation-play-state: paused;
  }

  @keyframes notify-countdown {
    from {
      transform: scaleX(1);
    }
    to {
      transform: scaleX(0);
    }
  }

  :global(:root[data-reduced-motion="true"]) .notify-card,
  :global(:root[data-reduced-motion="true"]) .card-progress {
    animation: none;
  }

  :global(:root[data-reduced-motion="true"]) .notify-card,
  :global(:root[data-reduced-motion="true"]) .dismiss-all-btn,
  :global(:root[data-reduced-motion="true"]) .card-close,
  :global(:root[data-reduced-motion="true"]) .action-pill,
  :global(:root[data-reduced-motion="true"]) .reply-input,
  :global(:root[data-reduced-motion="true"]) .reply-send {
    transition: none;
  }

  :global(:root[data-reduced-motion="true"]) .action-pill:active,
  :global(:root[data-reduced-motion="true"]) .reply-send:active {
    transform: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .notify-card,
    .card-progress {
      animation: none;
    }

    .notify-card,
    .dismiss-all-btn,
    .card-close,
    .action-pill,
    .reply-input,
    .reply-send {
      transition: none;
    }

    .action-pill:active,
    .reply-send:active {
      transform: none;
    }
  }
</style>
