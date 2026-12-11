<script lang="ts">
  /**
   * Compact Fluid Liquid Glass update card living directly next to «Настройки»
   * inside the left sidebar drawer. Smoothly appears when an update arrives,
   * streams real download progress through both the α liquid emblem and unified
   * `.glass-progress-track`, and lets the user keep chatting uninterrupted.
   */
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

  async function toggleTranslateNotes() {
    if (!release) return;
    if (showTranslated) {
      showTranslated = false;
      return;
    }
    const targetLang = (typeof navigator !== "undefined" ? navigator.language : "ru").split("-")[0] || "ru";
    const cacheKey = `${release.version}:${targetLang}`;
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
  const releaseVersionKey = $derived(release?.version ?? "");
  const attemptId = $derived("attemptId" in updateState ? updateState.attemptId : "none");

  $effect(() => {
    void releaseVersionKey;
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
        return totalStr ? `${progressPercent}% · ${doneStr} / ${totalStr}` : `${progressPercent}%`;
      }
      const received = formatBytesRu(updateState.receivedBytes);
      return received ? `Получено ${received}` : "Загружаем пакет…";
    }
    if (updateState.kind === "verifying") {
      return updateState.step === "signature"
        ? "Проверяем подпись обновления…"
        : "Сохраняем черновики…";
    }
    if (updateState.kind === "waiting_recording") {
      return "Ждём окончания записи голосового…";
    }
    if (updateState.kind === "ready_to_install") {
      const ver = formatVersionBadge(updateState.release.version, updateState.release.displayVersion);
      return `${ver} · Готово к установке`;
    }
    if (updateState.kind === "installing") {
      return "Запускаем установку…";
    }
    if (updateState.kind === "error") {
      return updateState.message;
    }
    return "";
  });

  const title = $derived.by(() => {
    if (updateState.kind === "downloading") return "Загрузка обновления";
    if (updateState.kind === "verifying") return "Проверка обновления";
    if (updateState.kind === "waiting_recording") return "Обновление ждёт запись";
    if (updateState.kind === "ready_to_install") return "Обновление готово";
    if (updateState.kind === "installing") return "Установка обновления";
    if (updateState.kind === "error") return "Сбой обновления";
    return "Доступно обновление";
  });

  const previewNotes = $derived(
    release && release.notes.length > 0
      ? release.notes.slice(0, 3)
      : ["Новые визуальные улучшения Fluid Liquid Glass и исправления стабильности."],
  );
  const liveAnnouncement = $derived.by(() => {
    if (updateState.kind === "available") {
      return `Доступно обновление ${formatVersionBadge(updateState.release.version, updateState.release.displayVersion)}`;
    }
    if (updateState.kind === "verifying") {
      return updateState.step === "signature"
        ? "Проверяем подпись обновления"
        : "Сохраняем черновики перед установкой";
    }
    if (updateState.kind === "waiting_recording") {
      return "Ожидаем окончания записи голосового сообщения";
    }
    if (updateState.kind === "ready_to_install") {
      return `Обновление ${formatVersionBadge(updateState.release.version, updateState.release.displayVersion)} готово к установке`;
    }
    if (updateState.kind === "installing") {
      return "Запускаем установку обновления";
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
          aria-label="Загрузка обновления"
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

    {#if notesOpen && release}
      <div class="update-card__preview" id="{uid}-notes">
        <ul>
          {#each (showTranslated && translatedLines && translatedForKey.startsWith(`${release.version}:`) ? translatedLines : previewNotes) as line, idx (idx)}
            <li>{line}</li>
          {/each}
        </ul>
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

    <div class="update-card__actions">
      {#if release}
        <button
          type="button"
          class="update-card__ghost"
          aria-expanded={notesOpen}
          aria-controls="{uid}-notes"
          onclick={() => (notesOpen = !notesOpen)}
        >
          <Icon name={notesOpen ? "chevron-up" : "sparkle"} size={14} />
          <span>Изменения</span>
        </button>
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
        <button
          type="button"
          class="update-card__primary"
          use:squish={{ scale: 0.96 }}
          onclick={onDownload}
        >
          Обновить
        </button>
      {:else if updateState.kind === "downloading" && onCancel}
        <button
          type="button"
          class="update-card__ghost"
          onclick={onCancel}
        >
          Отмена
        </button>
      {:else if updateState.kind === "ready_to_install"}
        <button
          type="button"
          class="update-card__primary"
          use:squish={{ scale: 0.96 }}
          onclick={onInstall}
        >
          Установить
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

  .update-card[data-motion="reduced"] {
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
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .update-card[data-kind="error"] .update-card__sub {
    color: var(--danger);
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
    padding: 8px 10px;
    border-radius: 12px;
    background: rgb(255 255 255 / 5%);
    border: 1px solid var(--contour-edge);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }

  :global(:root[data-theme="light"]) .update-card__preview {
    background: rgb(15 23 42 / 4%);
  }

  .update-card__preview ul {
    margin: 0 0 8px;
    padding-left: 16px;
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
    padding: 6px 12px;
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

  :global(:root:is([data-reduced-motion="true"], [data-motion="reduced"], [data-eco="true"], [data-hq="false"])) .update-card {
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
    .update-card {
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
