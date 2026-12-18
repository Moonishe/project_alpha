<script lang="ts">
  import { untrack } from "svelte";
  import {
    api,
    describeError,
    effectivePrivacy,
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
    searchOnly = false,
    onprivacyUpdated,
    onsecurityUpdated,
  }: {
    privacy: AppSettings | null;
    accounts?: AccountInfo[];
    activeSlot?: string;
    securityStatus?: SecurityStatus | null;
    section?: "all" | "ghost" | "security";
    embedded?: boolean;
    searchOnly?: boolean;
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
  let secLoading = $state(true);
  let secDraftDirty = $state(false);
  const uid = `sec-${Math.random().toString(36).slice(2, 7)}`;
  let lastSyncedSecKey = "";
  function securityStatusKey(s: SecurityStatus): string {
    return `${s.hasPin ? 1 : 0}:${s.hasPanicPin ? 1 : 0}:${s.revealed ? 1 : 0}:${s.safeSlot ?? ""}:${s.autoHideTimeoutSec}:${s.hideNotifications ? 1 : 0}:${s.hideSettingsWhenMasked ? 1 : 0}:${s.hiddenSlots.join(",")}`;
  }
  $effect(() => {
    if (!securityStatus) return;
    secLoading = false;
    const key = securityStatusKey(securityStatus);
    if (key !== lastSyncedSecKey) {
      lastSyncedSecKey = key;
      untrack(() => applySecurityDrafts(securityStatus, false));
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
    const valid = availableSlots.some((s) => s.slot === selectedSlot);
    if (!selectedSlot || !valid) {
      selectedSlot =
        (activeSlot && availableSlots.some((s) => s.slot === activeSlot) ? activeSlot : "") ||
        availableSlots[0]?.slot ||
        "";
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

  function applySecurityDrafts(next: SecurityStatus, forceDrafts = false) {
    secVersion += 1;
    secLoading = false;
    const prevWasNull = secStatus === null;
    secStatus = next;
    lastSyncedSecKey = securityStatusKey(next);
    const revokedAccess = next.hasPin && !next.revealed && next.hideSettingsWhenMasked;
    if (next.hasPin && !next.revealed) {
      currentPinInput = "";
      newPinInput = "";
      panicPinInput = "";
      unlockPinInput = "";
    }
    if (forceDrafts || prevWasNull || !secDraftDirty || revokedAccess) {
      hiddenDraft = [...next.hiddenSlots];
      safeSlotDraft = next.safeSlot ?? "";
      autoHideDraft = next.autoHideTimeoutSec;
      hideNotificationsDraft = next.hideNotifications;
      hideSettingsDraft = next.hideSettingsWhenMasked;
      secDraftDirty = false;
    }
  }

  function commitSecurityStatus(next: SecurityStatus, meta?: { wipedSlots?: string[] }, forceDrafts = false) {
    applySecurityDrafts(next, forceDrafts);
    onsecurityUpdated?.(next, meta);
  }

  async function loadSecurity() {
    const myVersion = secVersion;
    secLoading = secStatus === null;
    try {
      const next = await api.securityStatus();
      if (myVersion !== secVersion || secBusy) return;
      applySecurityDrafts(next, false);
    } catch (err) {
      if (myVersion !== secVersion || secBusy) return;
      secError = describeError(err);
    } finally {
      if (myVersion === secVersion) secLoading = false;
    }
  }

  $effect(() => {
    if (!searchOnly) {
      untrack(() => {
        void loadSecurity();
      });
    }
  });

  let profileSeq = 0;

  async function updateField(key: Exclude<keyof AccountPrivacyProfile, "spoilerChatIds">, value: boolean) {
    if (!selectedSlot || profileBusy) return;
    const reqSlot = selectedSlot;
    const seq = ++profileSeq;
    const nextProfile = { ...profileDraft, [key]: value };
    profileDraft = nextProfile;
    profileBusy = true;
    profileError = "";
    try {
      const updated = await api.setAccountPrivacy(reqSlot, nextProfile, key);
      if (seq !== profileSeq) return;
      onprivacyUpdated?.(updated);
    } catch (err) {
      if (selectedSlot === reqSlot && seq === profileSeq) {
        // A newer snapshot can arrive while this write is pending.
        profileDraft = effectivePrivacy(privacy, reqSlot) ?? globalDefaults(privacy);
        profileError = describeError(err);
      }
    } finally {
      if (seq === profileSeq) profileBusy = false;
    }
  }

  async function resetProfile() {
    if (!selectedSlot || profileBusy) return;
    const reqSlot = selectedSlot;
    const seq = ++profileSeq;
    profileBusy = true;
    profileError = "";
    try {
      const updated = await api.clearAccountPrivacy(reqSlot);
      if (seq !== profileSeq) return;
      onprivacyUpdated?.(updated);
    } catch (err) {
      if (selectedSlot === reqSlot && seq === profileSeq) {
        profileError = describeError(err);
      }
    } finally {
      if (seq === profileSeq) profileBusy = false;
    }
  }

  async function handleSetPin() {
    if (secBusy || !secStatus || newPinInput.trim().length < 4) return;
    const myVersion = secVersion;
    secBusy = true;
    secError = "";
    secNotice = "";
    try {
      const next = await api.securitySetPin(
        secStatus.hasPin ? currentPinInput.trim() : null,
        newPinInput.trim(),
      );
      if (myVersion !== secVersion) return;
      commitSecurityStatus(next);
      currentPinInput = "";
      newPinInput = "";
      secNotice = "Rust PIN сохранён (PBKDF2-SHA256)";
    } catch (err) {
      if (myVersion === secVersion) secError = describeError(err);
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
    const myVersion = secVersion;
    secBusy = true;
    secError = "";
    secNotice = "";
    try {
      const next = await api.securitySetPanicPin(
        secStatus?.hasPin ? currentPinInput.trim() : null,
        clear ? null : panicPinInput.trim(),
      );
      if (myVersion !== secVersion) return;
      commitSecurityStatus(next);
      panicPinInput = "";
      currentPinInput = "";
      secNotice = clear ? "Panic PIN удалён" : "Panic PIN сохранён";
    } catch (err) {
      if (myVersion === secVersion) secError = describeError(err);
    } finally {
      secBusy = false;
    }
  }

  async function handleClearPin() {
    if (secBusy || !currentPinInput.trim()) return;
    const myVersion = secVersion;
    secBusy = true;
    secError = "";
    secNotice = "";
    try {
      const next = await api.securityClearPin(currentPinInput.trim());
      if (myVersion !== secVersion) return;
      commitSecurityStatus(next);
      currentPinInput = "";
      secNotice = "Rust PIN отключён";
    } catch (err) {
      if (myVersion === secVersion) secError = describeError(err);
    } finally {
      secBusy = false;
    }
  }

  async function handleVerifyUnlock() {
    if (secBusy || !unlockPinInput.trim()) return;
    const pin = unlockPinInput.trim();
    unlockPinInput = "";
    const myVersion = secVersion;
    secBusy = true;
    secError = "";
    secNotice = "";
    try {
      const res = await api.securityVerifyPin(pin);
      if (myVersion !== secVersion) return;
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
      if (myVersion === secVersion) secError = describeError(err);
    } finally {
      secBusy = false;
    }
  }

  async function handleLockHidden() {
    if (secBusy) return;
    const myVersion = secVersion;
    secBusy = true;
    secError = "";
    secNotice = "";
    try {
      const next = await api.securityLockHidden();
      if (myVersion !== secVersion) return;
      commitSecurityStatus(next);
      secNotice = "Скрытые аккаунты снова замаскированы";
    } catch (err) {
      if (myVersion === secVersion) secError = describeError(err);
    } finally {
      secBusy = false;
    }
  }

  function toggleHiddenSlot(slot: string, checked: boolean) {
    secDraftDirty = true;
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
    const reqVersion = secVersion;
    try {
      const next = await api.securitySetHiddenConfig({
        hiddenSlots: hiddenDraft,
        safeSlot: safeSlotDraft || null,
        autoHideTimeoutSec: autoHideDraft,
        hideNotifications: hideNotificationsDraft,
        hideSettingsWhenMasked: hideSettingsDraft,
      });
      if (reqVersion !== secVersion) return;
      commitSecurityStatus(next, undefined, true);
      secNotice = "Настройки скрытых аккаунтов сохранены";
    } catch (err) {
      if (reqVersion === secVersion) secError = describeError(err);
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
        <span class="sec-note essential">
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

    <div class="ghost-subhead">Режим невидимки</div>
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
        <span class="pref-copy"><span class="pref-title">Не показывать «печатает…»</span></span>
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
    </div>

    <div class="ghost-subhead">Anti-Delete и сохранение</div>
    <div class="pref-grid-2">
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
      <label class="pref-row compact pref-span-full">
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
      <p class="sec-err" role="alert">{profileError}</p>
    {/if}
  {:else}
    <div class="sec-note">Нет доступных слотов аккаунтов.</div>
  {/if}
{/snippet}

{#snippet securityBody()}
  <div class="sec-row">
    <div class="sec-copy">
      <span class="sec-title">
        {#if secStatus === null}
          {secLoading ? "Проверка статуса Rust PIN…" : "Статус Rust PIN недоступен"}
        {:else if secStatus.hasPin}
          Rust PIN активен (PBKDF2-SHA256)
        {:else}
          Rust PIN не задан
        {/if}
      </span>
      <span class="sec-note essential">
        {#if secStatus === null}
          {secLoading
            ? "Загружаем состояние защищённого хранилища…"
            : "Не удалось получить статус защиты. Повторите попытку позже."}
        {:else if secStatus.hasPin}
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

  {#if secStatus !== null}
    {#if secStatus.hasPin && !secStatus.revealed}
      <div class="sec-inline">
        <input
          class="os-input"
          type="password"
          aria-label="Введите PIN для управления скрытыми аккаунтами"
          disabled={secBusy}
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
      {#if secStatus.hasPin}
        <div class="pref-stack">
          <label class="sec-title" for={`${uid}-cur`}>Текущий PIN</label>
          <input
            id={`${uid}-cur`}
            class="os-input"
            type="password"
            autocomplete="current-password"
            disabled={secBusy}
            bind:value={currentPinInput}
            placeholder="••••"
          />
        </div>
      {/if}
      <div class="pref-stack" class:pref-span-full={!secStatus.hasPin}>
        <label class="sec-title" for={`${uid}-new`}>{secStatus.hasPin ? "Новый PIN" : "Задать PIN"}</label>
        <div class="sec-inline">
          <input
            id={`${uid}-new`}
            class="os-input"
            type="password"
            autocomplete="new-password"
            disabled={secBusy}
            bind:value={newPinInput}
            placeholder="4–32 символа"
          />
          <button type="button" class="ghost" disabled={secBusy || newPinInput.trim().length < 4} onclick={handleSetPin}>
            {secStatus.hasPin ? "Сменить" : "Сохранить"}
          </button>
        </div>
      </div>
      <div class="pref-stack pref-span-full">
        <label class="sec-title" for={`${uid}-panic`}>
          Точечный Panic PIN {secStatus.hasPanicPin ? "(настроен)" : "(опционально)"}
        </label>
        <div class="sec-inline">
          <input
            id={`${uid}-panic`}
            class="os-input"
            type="password"
            autocomplete="new-password"
            disabled={secBusy}
            bind:value={panicPinInput}
            placeholder="Выйти из скрытых и перейти в safe слот"
          />
          <button type="button" class="ghost" disabled={secBusy || panicPinInput.trim().length < 4 || (secStatus.hasPin && currentPinInput.trim().length < 4)} onclick={() => handleSetPanicPin(false)}>
            Задать
          </button>
          {#if secStatus.hasPanicPin}
            <button type="button" class="ghost danger" disabled={secBusy || (secStatus.hasPin && currentPinInput.trim().length < 4)} onclick={() => handleSetPanicPin(true)}>
              Сброс
            </button>
          {/if}
        </div>
      </div>
    </div>

    {#if secStatus.hasPin}
      <div class="sec-inline sec-danger-bar">
        <button
          type="button"
          class="ghost danger"
          disabled={secBusy || currentPinInput.trim().length < 4}
          onclick={handleClearPin}
        >
          Удалить Rust PIN и Panic PIN
        </button>
        {#if currentPinInput.trim().length < 4}
          <span class="sec-note essential">Введите текущий PIN выше, чтобы разблокировать удаление</span>
        {/if}
      </div>
    {/if}
  {/if}

  {#if canManageHidden}
    <div class="sec-sub">
      <div class="ghost-subhead">Какие аккаунты скрывать</div>
      {#if accounts.length > 0}
        <div class="pref-grid-2 sec-acct-grid">
          {#each accounts as acc (acc.slot)}
            {@const label = formatAccountLabel(acc)}
            {@const hiddenOn = hiddenDraft.includes(acc.slot)}
            <label class="pref-row compact sec-check" title={label}>
              <span class="pref-copy"><span class="pref-title">{label}</span></span>
              <input
                type="checkbox"
                class="sr-only-input"
                checked={hiddenOn}
                disabled={secBusy}
                onchange={(e) => toggleHiddenSlot(acc.slot, e.currentTarget.checked)}
              />
              <span class="os-switch" class:on={hiddenOn} aria-hidden="true"></span>
            </label>
          {/each}
        </div>
      {:else}
        <div class="sec-note essential">Раскройте аккаунты или войдите в слот, чтобы выбрать скрываемые.</div>
      {/if}

      <div class="pref-grid-2">
        <label class="pref-stack">
          <span class="sec-title">Безопасный слот при Panic PIN</span>
          <select class="os-select" bind:value={safeSlotDraft} disabled={secBusy} onchange={() => (secDraftDirty = true)}>
            <option value="">Первый доступный</option>
            {#each accounts.filter((a) => !hiddenDraft.includes(a.slot)) as acc (acc.slot)}
              <option value={acc.slot}>{formatAccountLabel(acc)}</option>
            {/each}
          </select>
        </label>
        <label class="pref-stack">
          <span class="sec-title">Авто-скрытие после анлока</span>
          <select class="os-select" value={String(autoHideDraft)} disabled={secBusy} onchange={(e) => { autoHideDraft = Number(e.currentTarget.value); secDraftDirty = true; }}>
            <option value="0">Выключено</option>
            <option value="60">1 минута</option>
            <option value="120">2 минуты</option>
            <option value="300">5 минут</option>
            <option value="900">15 минут</option>
          </select>
        </label>
      </div>

      <div class="pref-grid-2">
        <label class="pref-row compact">
          <span class="pref-copy"><span class="pref-title">Глушить системные уведомления скрытых аккаунтов</span></span>
          <input type="checkbox" class="sr-only-input" bind:checked={hideNotificationsDraft} disabled={secBusy} onchange={() => (secDraftDirty = true)} />
          <span class="os-switch" class:on={hideNotificationsDraft} aria-hidden="true"></span>
        </label>
        <label class="pref-row compact">
          <span class="pref-copy"><span class="pref-title">Скрывать список слотов, пока не введён PIN</span></span>
          <input type="checkbox" class="sr-only-input" bind:checked={hideSettingsDraft} disabled={secBusy} onchange={() => (secDraftDirty = true)} />
          <span class="os-switch" class:on={hideSettingsDraft} aria-hidden="true"></span>
        </label>
      </div>

      <div class="sec-inline sec-footer">
        <button type="button" class="ghost" disabled={secBusy} onclick={saveHiddenConfig}>
          Сохранить конфигурацию скрытия
        </button>
      </div>
    </div>
  {/if}

  {#if secError}
    <p class="sec-err" role="alert">{secError}</p>
  {/if}
  {#if secNotice}
    <p class="sec-ok" role="status">{secNotice}</p>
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
    gap: 0;
    padding: 0;
  }
  .sec-inline .os-select {
    max-width: min(240px, 100%);
    min-width: 0;
  }
  .sec-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 10px var(--row-pad-x, 12px);
    flex-wrap: wrap;
  }
  .sec-copy {
    display: flex;
    flex-direction: column;
    gap: 2px;
    flex: 1 1 180px;
    min-width: 0;
  }
  :global(.settings-hub:not(.show-notes):not(.searching)) .sec-copy > .sec-note:not(.essential) {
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
    overflow-wrap: anywhere;
  }
  .sec-inline {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    min-width: 0;
  }
  .sec-danger-bar,
  .sec-footer,
  .sec-card > .sec-inline,
  .sec-embedded > .sec-inline,
  .sec-card > .sec-note,
  .sec-embedded > .sec-note {
    padding: 8px var(--row-pad-x, 12px);
  }
  .sec-inline .os-input {
    flex: 1 1 160px;
    width: auto;
    min-width: 0;
  }
  .sec-sub {
    display: flex;
    flex-direction: column;
    gap: 0;
    border-top: 1px solid var(--border);
  }
  .sec-check .pref-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .sec-acct-grid > .sec-check:last-child:nth-child(odd) {
    grid-column: 1 / -1;
    border-right: none;
  }
  .sec-err,
  .sec-ok {
    margin: 6px var(--row-pad-x, 12px) 10px;
    padding: 7px 10px;
    border-radius: 9px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    overflow-wrap: anywhere;
  }
  .sec-err {
    border: 1px solid color-mix(in srgb, var(--danger) 40%, transparent);
    background: color-mix(in srgb, var(--danger) 12%, transparent);
    color: var(--danger);
  }
  .sec-ok {
    border: 1px solid color-mix(in srgb, var(--ok) 40%, transparent);
    background: color-mix(in srgb, var(--ok) 12%, transparent);
    color: var(--ok);
  }
</style>
