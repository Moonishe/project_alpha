<script lang="ts">
  import { onMount } from "svelte";
  import {
    api,
    describeError,
    type AccountInfo,
    type AccountPrivacyProfile,
    type AppSettings,
    type SecurityStatus,
  } from "./ipc";

  import { sanitizeDisplayLabel } from "./textSanitize";

  let {
    privacy,
    accounts = [],
    activeSlot = "",
    securityStatus = null,
    section = "all",
    embedded = false,
    onprivacyUpdated,
    onsecurityUpdated,
  }: {
    privacy: AppSettings | null;
    accounts?: AccountInfo[];
    activeSlot?: string;
    securityStatus?: SecurityStatus | null;
    section?: "all" | "ghost" | "security";
    embedded?: boolean;
    onprivacyUpdated?: (next: AppSettings) => void;
    onsecurityUpdated?: (status: SecurityStatus, meta?: { wipedSlots?: string[] }) => void;
  } = $props();

  function formatAccountLabel(acc: AccountInfo): string {
    const raw = acc.name || acc.username || acc.slot;
    const clean = sanitizeDisplayLabel(raw) || (acc.username ? `@${acc.username}` : `Слот ${acc.slot}`);
    return clean;
  }

  let selectedSlot = $state("");
  let profileDraft = $state<AccountPrivacyProfile>({
    ghostRead: false,
    ghostTyping: false,
    ghostOnline: false,
    markReadAfterSend: false,
    saveDeleted: false,
    saveTtl: false,
    cacheRemovedChats: false,
    spoilerChatIds: [],
  });
  let profileBusy = $state(false);
  let profileError = $state("");

  let secStatus = $state<SecurityStatus | null>(null);
  let lastSyncedSecKey = "";
  function securityStatusKey(s: SecurityStatus): string {
    return `${s.hasPin ? 1 : 0}:${s.hasPanicPin ? 1 : 0}:${s.revealed ? 1 : 0}:${s.safeSlot ?? ""}:${s.autoHideTimeoutSec}:${s.hideNotifications ? 1 : 0}:${s.hideSettingsWhenMasked ? 1 : 0}:${s.hiddenSlots.join(",")}`;
  }
  $effect(() => {
    if (!securityStatus) return;
    const key = securityStatusKey(securityStatus);
    if (key !== lastSyncedSecKey) {
      lastSyncedSecKey = key;
      applySecurityDrafts(securityStatus);
    }
  });
  let secBusy = $state(false);
  let secError = $state("");
  let secNotice = $state("");

  let currentPinInput = $state("");
  let newPinInput = $state("");
  let panicPinInput = $state("");
  let unlockPinInput = $state("");

  let hiddenDraft = $state<string[]>([]);
  let safeSlotDraft = $state("");
  let autoHideDraft = $state(120);
  let hideNotificationsDraft = $state(true);
  let hideSettingsDraft = $state(true);

  const availableSlots = $derived.by(() => {
    const map = new Map<string, string>();
    for (const acc of accounts) {
      map.set(acc.slot, formatAccountLabel(acc));
    }
    if (activeSlot && !map.has(activeSlot)) {
      map.set(activeSlot, `Текущий слот (${activeSlot})`);
    }
    if (privacy?.accountPrivacy) {
      for (const slot of Object.keys(privacy.accountPrivacy)) {
        if (!map.has(slot)) map.set(slot, `Слот ${slot}`);
      }
    }
    return [...map.entries()].map(([slot, label]) => ({ slot, label }));
  });

  const isOverridden = $derived(
    Boolean(selectedSlot && privacy?.accountPrivacy && selectedSlot in privacy.accountPrivacy),
  );

  function globalDefaults(p: AppSettings | null): AccountPrivacyProfile {
    return {
      ghostRead: p?.ghostRead ?? false,
      ghostTyping: p?.ghostTyping ?? false,
      ghostOnline: p?.ghostOnline ?? false,
      markReadAfterSend: p?.markReadAfterSend ?? false,
      saveDeleted: p?.saveDeleted ?? false,
      saveTtl: p?.saveTtl ?? false,
      cacheRemovedChats: p?.cacheRemovedChats ?? false,
      spoilerChatIds: [],
    };
  }

  $effect(() => {
    if (!selectedSlot) {
      selectedSlot = activeSlot || availableSlots[0]?.slot || "";
    }
  });

  $effect(() => {
    if (!selectedSlot) {
      profileDraft = globalDefaults(privacy);
      return;
    }
    const existing = privacy?.accountPrivacy?.[selectedSlot];
    profileDraft = existing ? { ...existing, spoilerChatIds: [...existing.spoilerChatIds] } : globalDefaults(privacy);
  });

  let secVersion = 0;

  function applySecurityDrafts(next: SecurityStatus) {
    secVersion += 1;
    secStatus = next;
    lastSyncedSecKey = securityStatusKey(next);
    hiddenDraft = [...next.hiddenSlots];
    safeSlotDraft = next.safeSlot ?? "";
    autoHideDraft = next.autoHideTimeoutSec;
    hideNotificationsDraft = next.hideNotifications;
    hideSettingsDraft = next.hideSettingsWhenMasked;
  }

  function commitSecurityStatus(next: SecurityStatus, meta?: { wipedSlots?: string[] }) {
    applySecurityDrafts(next);
    onsecurityUpdated?.(next, meta);
  }

  async function loadSecurity() {
    const myVersion = secVersion;
    try {
      const next = await api.securityStatus();
      if (myVersion !== secVersion) return;
      applySecurityDrafts(next);
    } catch (err) {
      if (myVersion !== secVersion) return;
      secError = describeError(err);
    }
  }

  onMount(() => {
    void loadSecurity();
  });

  let profileSeq = 0;

  async function saveProfile(nextProfile: AccountPrivacyProfile, rollback?: AccountPrivacyProfile) {
    if (!selectedSlot || profileBusy) return;
    const reqSlot = selectedSlot;
    const seq = ++profileSeq;
    profileBusy = true;
    profileError = "";
    try {
      const updated = await api.setAccountPrivacy(reqSlot, nextProfile);
      if (selectedSlot !== reqSlot || seq !== profileSeq) return;
      onprivacyUpdated?.(updated);
    } catch (err) {
      if (selectedSlot === reqSlot && seq === profileSeq) {
        if (rollback) profileDraft = rollback;
        profileError = describeError(err);
      }
    } finally {
      if (seq === profileSeq) profileBusy = false;
    }
  }

  function updateField<K extends keyof AccountPrivacyProfile>(key: K, value: AccountPrivacyProfile[K]) {
    if (profileBusy) return;
    const prev = profileDraft;
    const next = { ...profileDraft, [key]: value };
    profileDraft = next;
    void saveProfile(next, prev);
  }

  async function resetProfile() {
    if (!selectedSlot || profileBusy) return;
    profileBusy = true;
    profileError = "";
    try {
      const updated = await api.clearAccountPrivacy(selectedSlot);
      onprivacyUpdated?.(updated);
    } catch (err) {
      profileError = describeError(err);
    } finally {
      profileBusy = false;
    }
  }

  async function handleSetPin() {
    if (secBusy || newPinInput.trim().length < 4) return;
    secBusy = true;
    secError = "";
    secNotice = "";
    try {
      const next = await api.securitySetPin(
        secStatus?.hasPin ? currentPinInput : null,
        newPinInput.trim(),
      );
      commitSecurityStatus(next);
      currentPinInput = "";
      newPinInput = "";
      secNotice = "Rust PIN сохранён (PBKDF2-SHA256)";
    } catch (err) {
      secError = describeError(err);
    } finally {
      secBusy = false;
    }
  }

  async function handleSetPanicPin(clear = false) {
    if (secBusy) return;
    if (secStatus?.hasPin && currentPinInput.trim().length < 4) {
      secError = "Введите текущий PIN для изменения Panic PIN";
      return;
    }
    secBusy = true;
    secError = "";
    secNotice = "";
    try {
      const next = await api.securitySetPanicPin(
        secStatus?.hasPin ? currentPinInput.trim() : null,
        clear ? null : panicPinInput.trim(),
      );
      commitSecurityStatus(next);
      panicPinInput = "";
      currentPinInput = "";
      secNotice = clear ? "Panic PIN удалён" : "Panic PIN сохранён";
    } catch (err) {
      secError = describeError(err);
    } finally {
      secBusy = false;
    }
  }

  async function handleClearPin() {
    if (secBusy || !currentPinInput.trim()) return;
    secBusy = true;
    secError = "";
    secNotice = "";
    try {
      const next = await api.securityClearPin(currentPinInput.trim());
      commitSecurityStatus(next);
      currentPinInput = "";
      secNotice = "Rust PIN отключён";
    } catch (err) {
      secError = describeError(err);
    } finally {
      secBusy = false;
    }
  }

  async function handleVerifyUnlock() {
    if (secBusy || !unlockPinInput.trim()) return;
    secBusy = true;
    secError = "";
    secNotice = "";
    try {
      const res = await api.securityVerifyPin(unlockPinInput.trim());
      unlockPinInput = "";
      commitSecurityStatus(
        res.status,
        res.outcome === "panic" ? { wipedSlots: res.wipedSlots ?? [] } : undefined,
      );
      if (res.outcome === "invalid") {
        secError = "Неверный PIN-код";
      } else if (res.outcome === "panic") {
        const failed = res.failedSlots ?? [];
        if (failed.length > 0) {
          secError = `Panic PIN: не удалось очистить слоты (${failed.join(", ")})`;
        } else {
          secNotice = "Активирован Panic PIN: скрытые аккаунты очищены";
        }
      } else {
        secNotice = "Скрытые аккаунты разблокированы";
      }
    } catch (err) {
      secError = describeError(err);
    } finally {
      secBusy = false;
    }
  }

  async function handleLockHidden() {
    if (secBusy) return;
    secBusy = true;
    secError = "";
    try {
      const next = await api.securityLockHidden();
      commitSecurityStatus(next);
      secNotice = "Скрытые аккаунты снова замаскированы";
    } catch (err) {
      secError = describeError(err);
    } finally {
      secBusy = false;
    }
  }

  function toggleHiddenSlot(slot: string, checked: boolean) {
    const next = checked
      ? [...new Set([...hiddenDraft, slot])]
      : hiddenDraft.filter((s) => s !== slot);
    hiddenDraft = next;
    if (next.includes(safeSlotDraft)) {
      safeSlotDraft = "";
    }
  }

  async function saveHiddenConfig() {
    if (secBusy) return;
    secBusy = true;
    secError = "";
    secNotice = "";
    try {
      const next = await api.securitySetHiddenConfig({
        hiddenSlots: hiddenDraft,
        safeSlot: safeSlotDraft || null,
        autoHideTimeoutSec: autoHideDraft,
        hideNotifications: hideNotificationsDraft,
        hideSettingsWhenMasked: hideSettingsDraft,
      });
      commitSecurityStatus(next);
      secNotice = "Настройки скрытых аккаунтов сохранены";
    } catch (err) {
      secError = describeError(err);
    } finally {
      secBusy = false;
    }
  }

  const canManageHidden = $derived(
    secStatus !== null && (!secStatus.hasPin || secStatus.revealed || !secStatus.hideSettingsWhenMasked),
  );
  const spoilerCount = $derived.by(() => {
    const set = new Set<number>([
      ...(privacy?.spoilerChatsBySlot?.[selectedSlot] ?? []),
      ...profileDraft.spoilerChatIds,
    ]);
    return set.size;
  });
</script>

{#snippet ghostBody()}
  {#if availableSlots.length > 0}
    <div class="sec-row">
      <div class="sec-copy">
        <span class="sec-title">Аккаунт</span>
        <span class="sec-note">
          {isOverridden
            ? `Индивидуальный профиль · Спойлер-чатов: ${spoilerCount}`
            : spoilerCount > 0
              ? `Общие настройки Ghost Мода · Спойлер-чатов: ${spoilerCount}`
              : "Использует общие настройки Ghost Мода"}
        </span>
      </div>
      <div class="sec-inline">
        <select class="os-select" bind:value={selectedSlot} disabled={profileBusy} aria-label="Выбор аккаунта для Ghost-профиля">
          {#each availableSlots as item (item.slot)}
            <option value={item.slot}>{item.label}</option>
          {/each}
        </select>
        {#if isOverridden}
          <button type="button" class="ghost" disabled={profileBusy} onclick={resetProfile}>
            Сбросить
          </button>
        {/if}
      </div>
    </div>

    <div class="pref-grid-2">
      <label class="pref-row compact">
        <span class="pref-copy"><span class="pref-title">Не отправлять прочтения</span></span>
        <input
          type="checkbox"
          class="sr-only-input"
          checked={profileDraft.ghostRead}
          disabled={profileBusy}
          onchange={(e) => updateField("ghostRead", e.currentTarget.checked)}
        />
        <span class="os-switch" class:on={profileDraft.ghostRead} aria-hidden="true"></span>
      </label>
      <label class="pref-row compact">
        <span class="pref-copy">
          <span class="pref-title">Читать после отправки</span>
          <span class="pref-note">Отправляет прочтение только после ответа в чат</span>
        </span>
        <input
          type="checkbox"
          class="sr-only-input"
          checked={profileDraft.markReadAfterSend}
          disabled={profileBusy}
          onchange={(e) => updateField("markReadAfterSend", e.currentTarget.checked)}
        />
        <span class="os-switch" class:on={profileDraft.markReadAfterSend} aria-hidden="true"></span>
      </label>
      <label class="pref-row compact">
        <span class="pref-copy"><span class="pref-title">Скрывать «печатает…»</span></span>
        <input
          type="checkbox"
          class="sr-only-input"
          checked={profileDraft.ghostTyping}
          disabled={profileBusy}
          onchange={(e) => updateField("ghostTyping", e.currentTarget.checked)}
        />
        <span class="os-switch" class:on={profileDraft.ghostTyping} aria-hidden="true"></span>
      </label>
      <label class="pref-row compact">
        <span class="pref-copy"><span class="pref-title">Не показывать онлайн</span></span>
        <input
          type="checkbox"
          class="sr-only-input"
          checked={profileDraft.ghostOnline}
          disabled={profileBusy}
          onchange={(e) => updateField("ghostOnline", e.currentTarget.checked)}
        />
        <span class="os-switch" class:on={profileDraft.ghostOnline} aria-hidden="true"></span>
      </label>
      <label class="pref-row compact">
        <span class="pref-copy"><span class="pref-title">Сохранять удалённые (Anti-Delete)</span></span>
        <input
          type="checkbox"
          class="sr-only-input"
          checked={profileDraft.saveDeleted}
          disabled={profileBusy}
          onchange={(e) => updateField("saveDeleted", e.currentTarget.checked)}
        />
        <span class="os-switch" class:on={profileDraft.saveDeleted} aria-hidden="true"></span>
      </label>
      <label class="pref-row compact">
        <span class="pref-copy"><span class="pref-title">Сохранять TTL медиа</span></span>
        <input
          type="checkbox"
          class="sr-only-input"
          checked={profileDraft.saveTtl}
          disabled={profileBusy}
          onchange={(e) => updateField("saveTtl", e.currentTarget.checked)}
        />
        <span class="os-switch" class:on={profileDraft.saveTtl} aria-hidden="true"></span>
      </label>
      <label class="pref-row compact">
        <span class="pref-copy"><span class="pref-title">Кэшировать удалённые чаты</span></span>
        <input
          type="checkbox"
          class="sr-only-input"
          checked={profileDraft.cacheRemovedChats}
          disabled={profileBusy}
          onchange={(e) => updateField("cacheRemovedChats", e.currentTarget.checked)}
        />
        <span class="os-switch" class:on={profileDraft.cacheRemovedChats} aria-hidden="true"></span>
      </label>
    </div>
    {#if profileError}
      <p class="sec-err">{profileError}</p>
    {/if}
  {:else}
    <div class="sec-note">Нет доступных слотов аккаунтов.</div>
  {/if}
{/snippet}

{#snippet securityBody()}
  <div class="sec-row">
    <div class="sec-copy">
      <span class="sec-title">
        {secStatus?.hasPin ? "Rust PIN активен (PBKDF2-SHA256)" : "Rust PIN не задан"}
      </span>
      <span class="sec-note">
        {#if secStatus?.hasPin}
          {secStatus.revealed
            ? `Скрытые аккаунты раскрыты (${secStatus.hiddenSlots.length})`
            : "Удерживайте заголовок списка чатов 3 сек. для раскрытия или Panic PIN"}
        {:else}
          Задайте PIN (4–32 символа), чтобы скрывать выбранные аккаунты из списка, трея и уведомлений
        {/if}
      </span>
    </div>
    {#if secStatus?.hasPin && secStatus.revealed}
      <button type="button" class="ghost" disabled={secBusy} onclick={handleLockHidden}>
        Скрыть сейчас
      </button>
    {/if}
  </div>

  {#if secStatus?.hasPin && !secStatus.revealed}
    <div class="sec-inline">
      <input
        class="os-input"
        type="password"
        bind:value={unlockPinInput}
        placeholder="Введите PIN для управления скрытыми аккаунтами"
        onkeydown={(e) => e.key === "Enter" && handleVerifyUnlock()}
      />
      <button type="button" class="ghost" disabled={secBusy || !unlockPinInput.trim()} onclick={handleVerifyUnlock}>
        Открыть
      </button>
    </div>
  {/if}

  <div class="pref-grid-2">
    {#if secStatus?.hasPin}
      <label class="pref-stack">
        <span class="sec-title">Текущий PIN</span>
        <input
          class="os-input"
          type="password"
          autocomplete="current-password"
          bind:value={currentPinInput}
          placeholder="••••"
        />
      </label>
    {/if}
    <label class="pref-stack">
      <span class="sec-title">{secStatus?.hasPin ? "Новый PIN" : "Задать PIN"}</span>
      <div class="sec-inline">
        <input
          class="os-input"
          type="password"
          autocomplete="new-password"
          bind:value={newPinInput}
          placeholder="4–32 символа"
        />
        <button type="button" class="ghost" disabled={secBusy || newPinInput.trim().length < 4} onclick={handleSetPin}>
          {secStatus?.hasPin ? "Сменить" : "Сохранить"}
        </button>
      </div>
    </label>
    <label class="pref-stack">
      <span class="sec-title">
        Точечный Panic PIN {secStatus?.hasPanicPin ? "(настроен)" : "(опционально)"}
      </span>
      <div class="sec-inline">
        <input
          class="os-input"
          type="password"
          autocomplete="new-password"
          bind:value={panicPinInput}
          placeholder="Выйти из скрытых и перейти в safe слот"
        />
        <button type="button" class="ghost" disabled={secBusy || panicPinInput.trim().length < 4 || (Boolean(secStatus?.hasPin) && currentPinInput.trim().length < 4)} onclick={() => handleSetPanicPin(false)}>
          Задать
        </button>
        {#if secStatus?.hasPanicPin}
          <button type="button" class="ghost danger" disabled={secBusy || (Boolean(secStatus?.hasPin) && currentPinInput.trim().length < 4)} onclick={() => handleSetPanicPin(true)}>
            Сброс
          </button>
        {/if}
      </div>
    </label>
  </div>

  {#if secStatus?.hasPin && currentPinInput.trim().length >= 4}
    <div class="sec-inline">
      <button type="button" class="ghost danger" disabled={secBusy} onclick={handleClearPin}>
        Удалить Rust PIN и Panic PIN
      </button>
    </div>
  {/if}

  {#if canManageHidden}
    <div class="sec-sub">
      <div class="sec-title">Какие аккаунты скрывать</div>
      {#if accounts.length > 0}
        <div class="sec-slots">
          {#each accounts as acc (acc.slot)}
            {@const label = formatAccountLabel(acc)}
            <label class="sec-check" title={acc.name || acc.username || acc.slot}>
              <input
                type="checkbox"
                checked={hiddenDraft.includes(acc.slot)}
                onchange={(e) => toggleHiddenSlot(acc.slot, e.currentTarget.checked)}
              />
              <span>{label}</span>
            </label>
          {/each}
        </div>
      {:else}
        <div class="sec-note">Раскройте аккаунты или войдите в слот, чтобы выбрать скрываемые.</div>
      {/if}

      <div class="pref-grid-2">
        <label class="pref-stack">
          <span class="sec-title">Безопасный слот при Panic PIN</span>
          <select class="os-select" bind:value={safeSlotDraft}>
            <option value="">Первый доступный</option>
            {#each accounts.filter((a) => !hiddenDraft.includes(a.slot)) as acc (acc.slot)}
              <option value={acc.slot}>{formatAccountLabel(acc)}</option>
            {/each}
          </select>
        </label>
        <label class="pref-stack">
          <span class="sec-title">Авто-скрытие после анлока</span>
          <select class="os-select" value={String(autoHideDraft)} onchange={(e) => (autoHideDraft = Number(e.currentTarget.value))}>
            <option value="0">Выключено</option>
            <option value="60">1 минута</option>
            <option value="120">2 минуты</option>
            <option value="300">5 минут</option>
            <option value="900">15 минут</option>
          </select>
        </label>
      </div>

      <label class="pref-row compact">
        <span class="pref-copy"><span class="pref-title">Глушить системные уведомления скрытых аккаунтов</span></span>
        <input type="checkbox" class="sr-only-input" bind:checked={hideNotificationsDraft} />
        <span class="os-switch" class:on={hideNotificationsDraft} aria-hidden="true"></span>
      </label>
      <label class="pref-row compact">
        <span class="pref-copy"><span class="pref-title">Скрывать список слотов, пока не введён PIN</span></span>
        <input type="checkbox" class="sr-only-input" bind:checked={hideSettingsDraft} />
        <span class="os-switch" class:on={hideSettingsDraft} aria-hidden="true"></span>
      </label>

      <div class="sec-inline">
        <button type="button" class="ghost" disabled={secBusy} onclick={saveHiddenConfig}>
          Сохранить конфигурацию скрытия
        </button>
      </div>
    </div>
  {/if}

  {#if secError}
    <p class="sec-err">{secError}</p>
  {/if}
  {#if secNotice}
    <p class="sec-ok">{secNotice}</p>
  {/if}
{/snippet}

{#if section === "all" || section === "ghost"}
  {#if embedded}
    <div class="sec-embedded">{@render ghostBody()}</div>
  {:else}
    <div class="stage-section">
      <h3 class="group-title">Профили Ghost Мода по аккаунтам</h3>
      <div class="card-group sec-card">{@render ghostBody()}</div>
    </div>
  {/if}
{/if}

{#if section === "all" || section === "security"}
  {#if embedded}
    <div class="sec-embedded">{@render securityBody()}</div>
  {:else}
    <div class="stage-section">
      <h3 class="group-title">Скрытые аккаунты и Rust Panic PIN</h3>
      <div class="card-group sec-card">{@render securityBody()}</div>
    </div>
  {/if}
{/if}

<style>
  .sec-card,
  .sec-embedded {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px 14px;
  }
  .sec-embedded {
    padding: 0;
  }
  .sec-inline .os-select {
    max-width: 240px;
  }
  .sec-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }
  .sec-copy {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  :global(.settings-hub:not(.show-notes):not(.searching)) .sec-copy > .sec-note {
    display: none;
  }
  .sec-title {
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text);
  }
  .sec-note {
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }
  .sec-inline {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .sec-inline .os-input {
    flex: 1 1 160px;
    width: auto;
    min-width: 120px;
  }
  .sec-sub {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding-top: 8px;
    border-top: 1px solid var(--border);
  }
  .sec-slots {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .sec-check {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    max-width: min(240px, 100%);
    min-width: 0;
    padding: 5px 10px;
    border-radius: 10px;
    border: 1px solid var(--border);
    background: var(--bg-input);
    color: var(--text);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
  }
  .sec-check > span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  .sec-err {
    margin: 0;
    padding: 6px 10px;
    border-radius: 8px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    border: 1px solid color-mix(in srgb, var(--danger) 35%, transparent);
    background: color-mix(in srgb, var(--danger) 12%, transparent);
    color: var(--danger);
  }
  .sec-ok {
    margin: 0;
    padding: 6px 10px;
    border-radius: 8px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    border: 1px solid color-mix(in srgb, var(--ok) 35%, transparent);
    background: color-mix(in srgb, var(--ok) 12%, transparent);
    color: var(--ok);
  }
  :global(:root[data-theme="light"]) .sec-check {
    background: rgb(15 23 42 / 4%);
    border-color: rgb(15 23 42 / 12%);
  }
</style>
