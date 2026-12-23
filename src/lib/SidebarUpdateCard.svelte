<script lang="ts">
  /**
   * Compact Fluid Liquid Glass update card living directly next to «Настройки»
   * inside the left sidebar drawer. Smoothly appears when an update arrives,
   * streams real download progress through both the α liquid emblem and unified
   * `.glass-progress-track`, and lets the user keep chatting uninterrupted.
   */
  import { tick } from "svelte";
  import AlphaLiquidEmblem from "./AlphaLiquidEmblem.svelte";
  import Icon from "./Icon.svelte";
  import { squish } from "./liquidGlass";
  import { normalizeProgress, progressMotion, type ProgressState } from "./progressMotion";
  import { formatVersionBadge } from "./changelog";
  import { api } from "./ipc";
  import { formatBytesRu, type UpdateState } from "./updater.svelte";

  const translatedNotesCache = new Map<string, string[]>();

  let {
    state: updateState,
    motion = true,
    hasConsumedCompletion,
    onCompletionConsumed,
    onDownload,
    onCancel,
    onPostpone,
    onSkip,
    onInstall,
    onRetry,
    onOpenWhatsNew,
  }: {
    state: UpdateState;
    motion?: boolean;
    hasConsumedCompletion?: (token: string) => boolean;
    onCompletionConsumed?: (token: string) => void;
    onDownload: () => void;
    onCancel?: () => void;
    onPostpone?: () => void;
    onSkip?: () => void;
    onInstall: () => void;
    onRetry: () => void;
    onOpenWhatsNew: (version: string, notes: readonly string[]) => void;
  } = $props();

  const uid = $props.id();
  let notesOpen = $state(false);
  let showTranslated = $state(false);
  let translating = $state(false);
  let translatedLines = $state<string[] | null>(null);
  let translateError = $state("");
  let translatedForKey = $state("");
  let translateSeq = 0;

  async function postpone(event: MouseEvent) {
    const button = event.currentTarget as HTMLButtonElement;
    const actions = button.parentElement;
    const focused = button === document.activeElement;
    onPostpone?.();
    await tick();
    if (focused && actions?.isConnected && document.activeElement === document.body) {
      actions.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    }
  }

  async function toggleTranslateNotes() {
    if (!release) return;
    if (showTranslated) {
      showTranslated = false;
      return;
    }
    const targetLang = (typeof navigator !== "undefined" ? navigator.language : "ru").split("-")[0] || "ru";
    const cacheKey = `${releaseNotesKey}:${targetLang}`;
    const cached = translatedNotesCache.get(cacheKey);
    if (cached) {
      translatedLines = cached;
      translatedForKey = cacheKey;
      translateError = "";
      showTranslated = true;
      return;
    }
    const seq = ++translateSeq;
    translating = true;
    translateError = "";
    try {
      const joined = previewNotes.join("\n");
      const res = await api.translateText(joined, { targetLang });
      if (seq !== translateSeq) return;
      const out = (res?.text ?? "")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (out.length > 0) {
        translatedNotesCache.set(cacheKey, out);
        translatedLines = out;
        translatedForKey = cacheKey;
        showTranslated = true;
      } else {
        translateError = "Перевод не вернул текст";
      }
    } catch {
      if (seq !== translateSeq) return;
      translateError = "Не удалось перевести заметки";
    } finally {
      if (seq === translateSeq) {
        translating = false;
      }
    }
  }

  const visible = $derived(
    updateState.kind !== "idle" &&
      updateState.kind !== "checking" &&
      updateState.kind !== "disabled",
  );

  const release = $derived("release" in updateState ? updateState.release : null);
  const releaseNotesKey = $derived(JSON.stringify([release?.version ?? "", release?.notes ?? []]));
  const attemptId = $derived("attemptId" in updateState ? updateState.attemptId : "none");

  $effect(() => {
    void releaseNotesKey;
    notesOpen = false;
    translateSeq += 1;
    showTranslated = false;
    translating = false;
    translatedLines = null;
    translateError = "";
    translatedForKey = "";
  });

  const progressRatio = $derived.by<number | null>(() => {
    if (updateState.kind === "downloading") {
      return updateState.totalBytes && updateState.totalBytes > 0
        ? normalizeProgress(updateState.receivedBytes, updateState.totalBytes)
        : null;
    }
    if (
      updateState.kind === "verifying" ||
      updateState.kind === "waiting_recording" ||
      updateState.kind === "ready_to_install" ||
      updateState.kind === "installing"
    ) {
      return 1;
    }
    return 0;
  });

  const progressPercent = $derived(
    progressRatio !== null ? Math.round(progressRatio * 100) : null,
  );

  const emblemPhase = $derived.by<"idle" | "downloading" | "verifying" | "ready">(() => {
    if (updateState.kind === "downloading") return "downloading";
    if (updateState.kind === "verifying" || updateState.kind === "waiting_recording") return "verifying";
    if (updateState.kind === "ready_to_install" || updateState.kind === "installing") return "ready";
    return "idle";
  });

  const barState = $derived.by<ProgressState>(() => {
    if (updateState.kind === "downloading") {
      return updateState.totalBytes && updateState.totalBytes > 0 ? "running" : "indeterminate";
    }
    if (updateState.kind === "verifying" || updateState.kind === "waiting_recording") {
      return "running";
    }
    if (updateState.kind === "ready_to_install" || updateState.kind === "installing") {
      return "complete";
    }
    if (updateState.kind === "error") return "error";
    return "idle";
  });

  const completionToken = $derived.by(() => {
    if (updateState.kind !== "ready_to_install") return undefined;
    if (hasConsumedCompletion?.(updateState.attemptId)) return undefined;
    return updateState.attemptId;
  });

  const subtitle = $derived.by(() => {
    if (updateState.kind === "available") {
      const ver = formatVersionBadge(updateState.release.version, updateState.release.displayVersion);
      const sz = formatBytesRu(updateState.release.sizeBytes);
      return sz ? `${ver} · ${sz}` : ver;
    }
    if (updateState.kind === "downloading") {
      if (progressPercent !== null) {
        const doneStr = formatBytesRu(updateState.receivedBytes);
        const totalStr = formatBytesRu(updateState.totalBytes);
        return totalStr ? `${doneStr} из ${totalStr}` : doneStr;
      }
      const received = formatBytesRu(updateState.receivedBytes);
      return received ? `Получено ${received}` : "Загружаем пакет…";
    }
    if (updateState.kind === "verifying") {
      if (updateState.step === "signature") {
        return updateState.autoInstall
          ? "Проверяем подпись перед перезапуском…"
          : "Проверяем подпись обновления…";
      }
      return updateState.autoInstall
        ? "Сохраняем черновики перед перезапуском…"
        : "Сохраняем черновики…";
    }
    if (updateState.kind === "waiting_recording") {
      return "После обработки записи приложение перезапустится.";
    }
    if (updateState.kind === "ready_to_install") {
      const ver = formatVersionBadge(updateState.release.version, updateState.release.displayVersion);
      return `${ver} · Готово · потребуется перезапуск`;
    }
    if (updateState.kind === "installing") {
      return "Устанавливаем и перезапускаем приложение…";
    }
    if (updateState.kind === "error") {
      return updateState.message;
    }
    return "";
  });

  const title = $derived.by(() => {
    if (updateState.kind === "downloading") return "Загрузка обновления";
    if (updateState.kind === "verifying") return "Проверка обновления";
    if (updateState.kind === "waiting_recording") return "Ждём голосовое";
    if (updateState.kind === "ready_to_install") return "Обновление готово";
    if (updateState.kind === "installing") return "Установка обновления";
    if (updateState.kind === "error") return "Сбой обновления";
    return "Доступно обновление";
  });

  const previewNotes = $derived(release?.notes.slice(0, 3) ?? []);
  const liveAnnouncement = $derived.by(() => {
    if (updateState.kind === "available") {
      return `Доступно обновление ${formatVersionBadge(updateState.release.version, updateState.release.displayVersion)}`;
    }
    if (updateState.kind === "verifying") {
      if (updateState.step === "signature") {
        return updateState.autoInstall
          ? "Проверяем подпись обновления перед перезапуском"
          : "Проверяем подпись обновления";
      }
      return updateState.autoInstall
        ? "Сохраняем черновики перед перезапуском"
        : "Сохраняем черновики";
    }
    if (updateState.kind === "waiting_recording") {
      return "Установка начнётся после обработки голосового сообщения. Можно отложить её.";
    }
    if (updateState.kind === "ready_to_install") {
      return `Обновление ${formatVersionBadge(updateState.release.version, updateState.release.displayVersion)} готово к установке. Потребуется перезапуск приложения.`;
    }
    if (updateState.kind === "installing") {
      return "Устанавливаем обновление и перезапускаем приложение";
    }
    if (updateState.kind === "error") {
      return `Ошибка обновления: ${updateState.message}`;
    }
    return "";
  });
</script>

{#if visible}
  <section
    class="update-card glass-surface"
    data-testid="sidebar-update-card"
    data-kind={updateState.kind}
    data-motion={motion ? "full" : "reduced"}
    aria-label="Обновление приложения"
  >
    <span class="sr-only-live" role="status" aria-live="polite">{liveAnnouncement}</span>
    <div class="update-card__summary">
      <AlphaLiquidEmblem
        id="{uid}-emblem"
        size={44}
        progress={progressRatio}
        phase={emblemPhase}
        {motion}
        {completionToken}
        {onCompletionConsumed}
      />
      <div class="update-card__meta">
        <div class="update-card__title">{title}</div>
        <div class="update-card__sub">{subtitle}</div>
      </div>
    </div>

    {#if updateState.kind === "downloading" || updateState.kind === "verifying" || updateState.kind === "waiting_recording" || updateState.kind === "ready_to_install" || updateState.kind === "installing"}
      <div class="update-card__progress-row">
        <div
          class="glass-progress-track update-card__track"
          role="progressbar"
          aria-label={title}
          aria-valuetext={updateState.kind === "downloading" ? undefined : subtitle}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progressPercent ?? undefined}
          style:--progress={progressRatio ?? 0.35}
          use:progressMotion={{
            transferId: `${release?.id ?? "upd"}-${attemptId}`,
            state: barState,
          }}
        >
          <span class="glass-progress-fill" aria-hidden="true"></span>
          <span class="glass-progress-sheen" aria-hidden="true"></span>
        </div>
        {#if progressPercent !== null && updateState.kind === "downloading"}
          <span class="update-card__pct" aria-hidden="true">{progressPercent}%</span>
        {/if}
      </div>
    {/if}

    {#if updateState.kind === "downloading" && updateState.cancelError}
      <div class="update-card__cancel-error" role="alert">
        Не удалось отменить загрузку. Автоустановка отключена для этой загрузки.
      </div>
    {:else if updateState.kind === "downloading" && updateState.autoInstall}
      <div class="update-card__restart-note">
        После загрузки приложение автоматически перезапустится для установки.
      </div>
    {/if}

    {#if updateState.kind === "available" && updateState.release.manualOnly}
      <div class="update-card__sub">Обновите приложение через менеджер пакетов или GitHub Releases.</div>
    {:else if updateState.kind === "available"}
      <div class="update-card__restart-note">
        После загрузки приложение автоматически перезапустится для установки.
      </div>
    {/if}

    <div class="update-card__actions">
      {#if release && previewNotes.length}
        <button
          type="button"
          class="update-card__ghost"
          aria-expanded={notesOpen}
          aria-controls={notesOpen ? `${uid}-notes` : undefined}
          onclick={() => (notesOpen = !notesOpen)}
        >
          <Icon name={notesOpen ? "chevron-up" : "sparkle"} size={14} />
          <span>Изменения</span>
        </button>
      {/if}

      {#if notesOpen && release && previewNotes.length}
        <div class="update-card__preview" id="{uid}-notes">
          <ul>
            {#each (showTranslated && translatedLines && translatedForKey.startsWith(`${releaseNotesKey}:`) ? translatedLines : previewNotes) as line, idx (idx)}
              <li>{line}</li>
            {/each}
          </ul>
          {#if release.notes.length > previewNotes.length}
            <div class="update-card__more">
              Показаны {previewNotes.length} из {release.notes.length} — полный список в «Что нового»
            </div>
          {/if}
          {#if translateError}
            <div class="update-card__translate-err">{translateError}</div>
          {/if}
          <div class="update-card__preview-links">
            <button
              type="button"
              class="update-card__whatsnew-link"
              onclick={() => onOpenWhatsNew(release.version, release.notes)}
            >
              Открыть «Что нового»
            </button>
            <button
              type="button"
              class="update-card__whatsnew-link"
              disabled={translating}
              onclick={() => void toggleTranslateNotes()}
            >
              {translating ? "Переводим…" : showTranslated ? "Оригинал" : "Перевести"}
            </button>
          </div>
        </div>
      {/if}

      {#if updateState.kind === "available"}
        {#if onSkip}
          <button
            type="button"
            class="update-card__ghost"
            title="Пропустить эту версию в фоновых проверках"
            onclick={onSkip}
          >
            Пропустить
          </button>
        {/if}
        {#if !updateState.release.manualOnly}
          <button
            type="button"
            class="update-card__primary"
            use:squish={{ scale: 0.96 }}
            onclick={onDownload}
          >
            Обновить и перезапустить
          </button>
        {/if}
      {:else if updateState.kind === "downloading" && onCancel}
        <button
          type="button"
          class="update-card__ghost"
          disabled={updateState.cancelPending}
          onclick={onCancel}
        >
          {updateState.cancelPending ? "Отменяем…" : updateState.cancelError ? "Повторить отмену" : "Отмена"}
        </button>
      {:else if updateState.kind === "waiting_recording" && onPostpone}
        <button type="button" class="update-card__ghost" onclick={postpone}>
          Позже
        </button>
      {:else if updateState.kind === "ready_to_install"}
        <button
          type="button"
          class="update-card__primary"
          use:squish={{ scale: 0.96 }}
          onclick={onInstall}
        >
          Перезапустить и установить
        </button>
      {:else if updateState.kind === "error" && updateState.retryable}
        <button
          type="button"
          class="update-card__primary"
          use:squish={{ scale: 0.96 }}
          onclick={onRetry}
        >
          Повторить
        </button>
      {/if}
    </div>
  </section>
{/if}

<style>
  .sr-only-live {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
    border: 0;
  }

  .update-card {
    --glass-progress-from: var(--icon-gradient-start, var(--accent));
    --glass-progress-to: var(--icon-gradient-end, var(--accent));
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px;
    margin-bottom: 8px;
    border-radius: 20px;
    animation: update-card-enter 220ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .update-card[data-motion="reduced"],
  .update-card[data-motion="reduced"] .update-card__preview {
    animation: none;
  }

  .update-card[data-motion="reduced"] .update-card__ghost,
  .update-card[data-motion="reduced"] .update-card__primary {
    transition: none;
  }

  .update-card[data-motion="reduced"] .update-card__ghost:active:not(:disabled),
  .update-card[data-motion="reduced"] .update-card__primary:active:not(:disabled) {
    transform: none;
  }

  .update-card__summary {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }

  .update-card__meta {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .update-card__title {
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text);
    line-height: 1.25;
  }

  .update-card__sub {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    line-height: 1.3;
    overflow-wrap: anywhere;
    font-variant-numeric: tabular-nums;
  }

  .update-card[data-kind="error"] .update-card__sub {
    color: var(--danger);
  }

  .update-card__cancel-error {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--danger);
    line-height: 1.35;
  }

  .update-card__restart-note,
  .update-card__more {
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    line-height: 1.35;
  }

  .update-card__more {
    margin: 0 0 6px;
  }

  .update-card__progress-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .update-card__track {
    flex: 1;
    height: 6px;
  }

  .update-card__pct {
    flex: none;
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    font-variant-numeric: tabular-nums;
    color: var(--text-dim);
  }

  .update-card__preview {
    flex: 1 0 100%;
    overflow-wrap: anywhere;
    min-width: 0;
    padding: 8px 10px;
    border-radius: 12px;
    background: rgb(255 255 255 / 5%);
    border: 1px solid var(--contour-edge);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }

  .update-card[data-motion="full"] .update-card__preview {
    animation: update-card-enter 160ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  :global(:root[data-theme="light"]) .update-card__preview {
    background: rgb(15 23 42 / 4%);
  }

  .update-card__preview ul {
    margin: 0 0 8px;
    padding-inline-start: 1.25em;
    max-height: min(30vh, 14em);
    overflow-y: auto;
    scrollbar-width: thin;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .update-card__preview-links {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }

  .update-card__translate-err {
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    color: var(--danger, #f87171);
  }

  .update-card__whatsnew-link {
    background: none;
    border: none;
    padding: 4px 0;
    color: var(--accent);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    cursor: pointer;
    text-align: left;
  }

  .update-card__whatsnew-link:hover {
    text-decoration: underline;
  }

  .update-card__actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .update-card__actions:empty {
    display: none;
  }

  .update-card__ghost,
  .update-card__primary {
    min-height: 36px;
    min-width: 0;
    max-width: 100%;
    overflow-wrap: anywhere;
    flex: 1 0 auto;
    padding: 6px 10px;
    border-radius: 12px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    cursor: pointer;
    border: 1px solid transparent;
    transition: background-color 140ms ease, filter 140ms ease, transform 110ms ease;
  }

  .update-card__ghost {
    background: rgb(255 255 255 / 7%);
    border-color: var(--contour-edge);
    color: var(--text);
  }

  .update-card__ghost:hover:not(:disabled) {
    background: rgb(255 255 255 / 13%);
  }

  :global(:root[data-theme="light"]) .update-card__ghost {
    background: rgb(15 23 42 / 5%);
  }

  :global(:root[data-theme="light"]) .update-card__ghost:hover:not(:disabled) {
    background: rgb(15 23 42 / 10%);
  }

  .update-card__primary {
    margin-inline-start: auto;
    background: var(--accent);
    color: var(--accent-text);
  }

  .update-card__primary:hover:not(:disabled) {
    filter: brightness(1.06);
  }

  :global(:root[data-theme="light"]) .update-card__primary:hover:not(:disabled) {
    filter: brightness(0.94);
  }

  .update-card__ghost:active:not(:disabled),
  .update-card__primary:active:not(:disabled) {
    transform: scale(0.97);
  }

  .update-card__ghost:focus-visible,
  .update-card__primary:focus-visible,
  .update-card__whatsnew-link:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  @keyframes update-card-enter {
    from {
      opacity: 0;
      transform: translateY(6px);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  :global(:root:is([data-reduced-motion="true"], [data-motion="reduced"], [data-eco="true"], [data-hq="false"], [data-bg-idle="true"])) :is(.update-card, .update-card__preview) {
    animation: none !important;
  }

  :global(:root:is([data-reduced-motion="true"], [data-motion="reduced"])) .update-card__ghost,
  :global(:root:is([data-reduced-motion="true"], [data-motion="reduced"])) .update-card__primary {
    transition: none;
  }

  :global(:root:is([data-reduced-motion="true"], [data-motion="reduced"])) .update-card__ghost:active:not(:disabled),
  :global(:root:is([data-reduced-motion="true"], [data-motion="reduced"])) .update-card__primary:active:not(:disabled) {
    transform: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .update-card,
    .update-card__preview {
      animation: none !important;
    }

    .update-card__ghost,
    .update-card__primary {
      transition: none;
    }

    .update-card__ghost:active:not(:disabled),
    .update-card__primary:active:not(:disabled) {
      transform: none;
    }
  }
</style>
