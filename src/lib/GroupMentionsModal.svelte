<script lang="ts">
  import { onMount, tick } from "svelte";
  import {
    readGroupMentions,
    mergeGroupMentionChanges,
    parseUsernames,
    saveGroupMentions,
    type GroupMentionsConfig,
    type MentionGroup,
  } from "./groupMentions";
  import Icon from "./Icon.svelte";
  import Confirm from "./Confirm.svelte";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";
  import { floatingWindow } from "./floatingWindow";
  import { squish } from "./liquidGlass";
  import { screenMask } from "./streamer";
  const mask = screenMask();
  const masked = $derived(mask.enabled());

  let { onclose }: { onclose: () => void } = $props();
  const formId = $props.id();

  let box = $state<HTMLDivElement>();
  let invoker: HTMLElement | null = null;
  function readGroups(): GroupMentionsConfig | null {
    const saved = readGroupMentions();
    if (!saved) return null;
    // Keep every row editable even if legacy data reused an ID or the editor sentinel.
    const taken = new Set(["__new__", ...saved.groups.map((group) => group.id)]);
    const seen = new Set(["__new__"]);
    for (const group of saved.groups) {
      if (seen.has(group.id)) {
        let suffix = 1;
        while (taken.has(group.id + "-" + suffix)) suffix++;
        group.id += "-" + suffix;
        taken.add(group.id);
      }
      seen.add(group.id);
    }
    return saved;
  }

  const readError = "Не удалось прочитать группы. Откройте список заново, чтобы повторить попытку.";
  const initial = readGroups();
  let config = $state<GroupMentionsConfig>(initial ?? { enabled: true, groupsOnly: true, groups: [] });
  let unreadable = $state(!initial);
  let storageError = $state(initial ? "" : readError);
  let discard = $state<"editor" | "modal" | null>(null);
  let deleteTarget = $state<MentionGroup | null>(null);
  let errorEl = $state<HTMLParagraphElement>();
  let originalDraft = "";

  // Editor state for creating or editing a mention group.
  let editingId = $state<string | null>(null);
  let draftTrigger = $state("");
  let draftUsers = $state("");
  let draftCooldown = $state(30);
  let draftEnabled = $state(true);
  let formError = $state("");

  const parsedPreview = $derived(parseUsernames(draftUsers));

  $effect(() => {
    if (errorEl && (formError || storageError)) errorEl.scrollIntoView?.({ block: "nearest" });
  });

  $effect(() => {
    if (masked) {
      discard = null;
      deleteTarget = null;
    }
  });

  function covered() {
    return overlayAboveDrawerOpen(box) || Array.from(document.querySelectorAll('[role="alertdialog"]'))
      .some(el => !el.closest('[hidden], [inert], [aria-hidden="true"]'));
  }

  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!covered()) box?.focus({ preventScroll: true });
    return () => {
      const active = document.activeElement;
      if (
        invoker?.isConnected &&
        (!active || active === document.body || box?.contains(active)) &&
        !invoker.closest("[inert], [hidden]") && !covered()
      ) {
        invoker.focus();
      }
    };
  });

  function draftSignature() {
    return JSON.stringify([draftTrigger, draftUsers, draftCooldown, draftEnabled]);
  }

  function requestClose(scope: "editor" | "modal" = "modal") {
    if (editingId !== null && draftSignature() !== originalDraft) {
      discard = scope;
      return;
    }
    if (scope === "editor") cancelEdit();
    else onclose();
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (event.key !== "Escape" && event.key !== "Tab") return;
    if (discard || deleteTarget || covered()) return;
    if (event.key === "Escape") {
      if (event.repeat) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      requestClose(editingId !== null && !masked ? "editor" : "modal");
    } else {
      trapFocusInContainer(event, box);
    }
  }

  function persist(next: GroupMentionsConfig) {
    if (masked) return false;
    const latest = readGroups();
    if (!latest) {
      storageError = readError;
      return false;
    }
    if (unreadable) {
      // The defaults on screen never represented a successful read. Let the
      // user review the restored settings before changing anything.
      unreadable = false;
      config = latest;
      storageError = "Группы загружены. Проверьте настройки и повторите действие.";
      return false;
    }
    const merged = mergeGroupMentionChanges(config, next, latest);
    if (!merged) {
      storageError = "Эта группа уже изменена или удалена. Откройте список заново и проверьте изменения.";
      return false;
    }
    const saved = saveGroupMentions(merged);
    if (!saved) {
      storageError = "Не удалось сохранить изменения. Повторите попытку.";
      return false;
    }
    storageError = "";
    config = saved;
    return true;
  }

  function toggleEnabled() {
    persist({ ...config, enabled: !config.enabled });
  }

  function toggleGroupsOnly() {
    persist({ ...config, groupsOnly: !config.groupsOnly });
  }

  async function focusAfterRender(groupId?: string) {
    await tick();
    if (!box?.isConnected || covered()) return;
    const target = editingId !== null
      ? box.querySelector<HTMLInputElement>(".editor input")
      : Array.from(box.querySelectorAll<HTMLButtonElement>("[data-edit-group]"))
          .find((button) => button.dataset.editGroup === groupId) ?? box.querySelector<HTMLButtonElement>(".add-group-btn");
    target?.focus();
  }

  function startNew() {
    editingId = "__new__";
    draftTrigger = "";
    draftUsers = "";
    draftCooldown = 30;
    draftEnabled = true;
    originalDraft = draftSignature();
    formError = "";
    void focusAfterRender();
  }

  function startEdit(group: MentionGroup) {
    editingId = group.id;
    draftTrigger = group.trigger;
    draftUsers = group.usernames.map((u) => `@${u}`).join(", ");
    draftCooldown = group.cooldownSec;
    draftEnabled = group.enabled;
    originalDraft = draftSignature();
    void focusAfterRender();
    formError = "";
  }

  function cancelEdit() {
    void focusAfterRender(editingId ?? undefined);
    editingId = null;
    formError = "";
  }

  function saveGroup(event: SubmitEvent) {
    event.preventDefault();
    if (!editingId || masked || discard || deleteTarget) return;
    formError = "";
    storageError = "";
    const trigger = draftTrigger.trim().replace(/^(?:[@/]\s*)+/, "");
    const usernames = parseUsernames(draftUsers);
    if (!trigger) {
      formError = "Укажите слово-триггер (например, команда или all).";
      return;
    }
    if (usernames.length === 0) {
      formError = "Добавьте хотя бы один корректный @username.";
      return;
    }
    if (!Number.isSafeInteger(draftCooldown) || draftCooldown < 0) {
      formError = "Укажите задержку целым числом секунд от нуля.";
      return;
    }
    const cooldownSec = draftCooldown;
    const duplicate = config.groups.find(
      (g) => g.id !== editingId && g.trigger.trim().toLowerCase() === trigger.toLowerCase(),
    );
    if (duplicate) {
      formError = `Триггер «${trigger}» уже используется.`;
      return;
    }

    if (editingId === "__new__") {
      const id =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `grp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const created: MentionGroup = {
        id,
        trigger,
        usernames,
        cooldownSec,
        enabled: draftEnabled,
      };
      if (!persist({ ...config, groups: [...config.groups, created] })) return;
    } else if (editingId) {
      const saved = persist({
        ...config,
        groups: config.groups.map((g) =>
          g.id === editingId
            ? { ...g, trigger, usernames, cooldownSec, enabled: draftEnabled }
            : g,
        ),
      });
      if (!saved) return;
    }
    cancelEdit();
  }

  function toggleGroupItem(id: string) {
    persist({
      ...config,
      groups: config.groups.map((g) => (g.id === id ? { ...g, enabled: !g.enabled } : g)),
    });
  }

  function removeGroup(id: string) {
    const prevIndex = config.groups.findIndex((g) => g.id === id);
    const saved = persist({
      ...config,
      groups: config.groups.filter((g) => g.id !== id),
    });
    if (saved) {
      if (editingId === id) editingId = null;
      const nextGroup = config.groups[Math.min(prevIndex, config.groups.length - 1)];
      void focusAfterRender(nextGroup?.id);
    }
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="gm-overlay">
  <div class="backdrop" onclick={() => requestClose()} role="presentation"></div>
  <div
    class="modal glass-panel-static gm-modal"
    role="dialog"
    aria-modal="true"
    aria-label="Групповые упоминания"
    tabindex="-1"
    bind:this={box}
    use:floatingWindow={{ key: "group-mentions", minWidth: 400, minHeight: 340 }}
  >
    <header class="modal-head">
      <h2>Групповые упоминания</h2>
      <button
        type="button"
        class="sheet-close-btn"
        onclick={() => requestClose()}
        aria-label="Закрыть"
        use:squish={{ dragPull: true, scale: 0.94 }}
      >
        <Icon name="close" size={16} />
      </button>
    </header>

    <div class="gm-body">
    {#if masked}
      <p class="dim hint">Список упоминаний скрыт в режиме стримера</p>
    {:else}
    {#if editingId === null}
    <p class="dim hint">
      При отправке слово-триггер заменяется на @имена участников. Группы общие для всех аккаунтов.
    </p>

    {#if storageError}
      <p class="error" role="alert" bind:this={errorEl}>{storageError}</p>
    {/if}
    <div class="toggles">
      <div class="toggle-row">
        <span class="toggle-copy">Включить групповые упоминания</span>
        <button
          type="button"
          role="switch"
          aria-checked={config.enabled}
          aria-label="Включить групповые упоминания"
          class="os-switch"
          class:on={config.enabled}
          onclick={toggleEnabled}
          use:squish={{ dragPull: true, scale: 0.94 }}
        ></button>
      </div>

      <div class="toggle-row">
        <span class="toggle-copy">Только в группах</span>
        <button
          type="button"
          role="switch"
          aria-checked={config.groupsOnly}
          aria-label="Только в группах"
          class="os-switch"
          class:on={config.groupsOnly}
          onclick={toggleGroupsOnly}
          use:squish={{ dragPull: true, scale: 0.94 }}
        ></button>
      </div>
    </div>

    {/if}
  {#if editingId !== null}
    <form id={formId} class="editor" novalidate onsubmit={saveGroup}>
      <label class="field">
        <span>Команда / слово-триггер</span>
        <input
          bind:value={draftTrigger}
          placeholder="команда"
          autocomplete="off"
          spellcheck="false"
        />
      </label>

      <label class="field">
        <span>Участники (@username через запятую или пробел)</span>
        <textarea
          bind:value={draftUsers}
          rows="3"
          placeholder="@alice, @bob, https://t.me/charlie"
          spellcheck="false"
        ></textarea>
      </label>

      {#if parsedPreview.length > 0}
        <p class="dim preview-line">
          Будет упомянуто ({parsedPreview.length}): {parsedPreview.map((u) => `@${u}`).join(" ")}
        </p>
      {/if}

      <div class="editor-meta">
        <label class="field cooldown-field">
          <span>Задержка (сек)</span>
          <input type="number" min="0" step="1" bind:value={draftCooldown} />
        </label>

        <div class="editor-switch">
          <span>Активна</span>
          <button
            type="button"
            role="switch"
            aria-checked={draftEnabled}
            aria-label="Активна"
            class="os-switch"
            class:on={draftEnabled}
            onclick={() => (draftEnabled = !draftEnabled)}
            use:squish={{ dragPull: true, scale: 0.94 }}
          ></button>
        </div>
      </div>

      {#if formError || storageError}
        <p class="error" role="alert" bind:this={errorEl}>{formError || storageError}</p>
      {/if}

    </form>
  {:else}
    <div class="list-head">
      <span>Группы ({config.groups.length})</span>
      <button type="button" class="add-group-btn" disabled={unreadable} onclick={startNew} use:squish={{ dragPull: true, scale: 0.94 }}>
        <Icon name="plus" size={14} tone="solid" />
        <span>Добавить группу</span>
      </button>
    </div>

    <div class="group-list">
      {#each config.groups as group (group.id)}
        <div class="group-card">
          <div class="group-top">
            <div class="group-title">
              <strong>{group.trigger}</strong>
              <span class="dim meta">{group.usernames.length} участн., пауза {group.cooldownSec} с</span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={group.enabled}
              aria-label={`Переключить группу ${group.trigger}`}
              class="os-switch"
              class:on={group.enabled}
              onclick={() => toggleGroupItem(group.id)}
              use:squish={{ dragPull: true, scale: 0.94 }}
            ></button>
          </div>
          <p class="dim users-line">{group.usernames.map((u) => `@${u}`).join(" ")}</p>
          <div class="group-actions">
            <button
              type="button"
              class="ghost small-btn"
              data-edit-group={group.id}
              onclick={() => startEdit(group)}
              use:squish={{ dragPull: true, scale: 0.94 }}
            >
              Изменить
            </button>
            <button
              type="button"
              class="ghost small-btn danger-btn"
              aria-label={`Удалить группу «${group.trigger}»`}
              onclick={() => (deleteTarget = group)}
              use:squish={{ dragPull: true, scale: 0.94 }}
            >
              Удалить
            </button>
          </div>
        </div>
      {:else}
        <p class="dim empty-note">
          Пока нет групп. Создайте триггер, например «команда» или «all».
        </p>
      {/each}
    </div>
  {/if}
    {/if}
    </div>

  <footer class="actions" class:editing={editingId !== null && !masked}>
    {#if editingId !== null && !masked}
      <button type="button" class="ghost" onclick={() => requestClose("editor")}
        use:squish={{ dragPull: true, scale: 0.94 }}>Отмена</button>
      <button type="submit" form={formId} use:squish={{ dragPull: true, scale: 0.94 }}>Сохранить группу</button>
    {:else}
      <button type="button" class="ghost" onclick={() => requestClose()}
        use:squish={{ dragPull: true, scale: 0.94 }}>Закрыть</button>
    {/if}
  </footer>
  </div>
</div>

{#if discard}
  <Confirm
    title="Отменить изменения?"
    text="Несохранённые изменения группы будут потеряны."
    confirmLabel="Не сохранять"
    onconfirm={() => {
      const scope = discard;
      discard = null;
      if (scope === "modal") onclose();
      else cancelEdit();
    }}
    oncancel={() => (discard = null)}
  />
{/if}

{#if deleteTarget && !masked}
  <Confirm
    title={`Удалить группу «${deleteTarget.trigger}»?`}
    text={`Триггер «${deleteTarget.trigger}» и список участников (${deleteTarget.usernames.length}) будут удалены навсегда.`}
    confirmLabel="Удалить"
    onconfirm={() => {
      const target = deleteTarget;
      deleteTarget = null;
      if (target) removeGroup(target.id);
    }}
    oncancel={() => (deleteTarget = null)}
  />
{/if}

<style>
  .gm-overlay {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 50);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
  }

  .backdrop {
    position: absolute;
    inset: 0;
    background: var(--scrim);
  }

  .gm-modal {
    position: relative;
    container: mentions / inline-size;
    z-index: 1;
    width: min(460px, 100%);
    max-height: calc(100dvh - 32px);
    overflow: hidden;
    display: flex;
    flex-direction: column;
    gap: 0;
    padding: 0;
    border-radius: var(--radius-sheet, 22px);
    color: var(--text);
  }

  .modal-head {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 16px 20px 12px;
    border-bottom: 1px solid color-mix(in srgb, var(--contour-edge) 70%, transparent);
  }

  .gm-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 14px 20px;
  }

  h2 {
    margin: 0;
    font-size: calc(18px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .gm-modal :is(input:not([type="checkbox"]):not([type="radio"]), textarea, button:not(.sheet-close-btn):not(.chip):not(.pill):not(.os-switch)) {
    border-radius: var(--radius-control, 12px);
  }

  .gm-modal .os-switch {
    padding: 0;
    border: 0;
    flex: none;
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .field > span {
    color: var(--text-dim);
  }

  .hint {
    margin: 0;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .toggles {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 12px;
    border-radius: var(--radius-control, 12px);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-raised) 80%, rgb(12 16 24 / 72%));
    border: 1px solid rgb(255 255 255 / 11%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 9%),
      0 4px 14px rgb(0 0 0 / 16%);
  }

  .toggle-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  .toggle-copy {
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
  }

  .list-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .add-group-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }

  .group-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .group-card {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px;
    border-radius: var(--radius-control, 12px);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-raised) 80%, rgb(12 16 24 / 72%));
    border: 1px solid rgb(255 255 255 / 11%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 9%),
      0 4px 14px rgb(0 0 0 / 16%);
  }

  .group-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  .group-title {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 3px;
    flex: 1;
    min-width: 0;
  }

  .group-title strong {
    max-width: 100%;
    overflow-wrap: anywhere;
  }

  .meta {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
  }

  .users-line {
    margin: 0;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    overflow-wrap: anywhere;
  }

  .group-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }

  .small-btn {
    padding: 6px 10px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  .danger-btn {
    color: var(--danger);
  }

  .empty-note {
    margin: 0;
    padding: 16px;
    text-align: center;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .editor {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 12px;
    border-radius: var(--radius-control, 12px);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-raised) 80%, rgb(12 16 24 / 72%));
    border: 1px solid rgb(255 255 255 / 11%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 9%),
      0 4px 14px rgb(0 0 0 / 16%);
  }

  .gm-modal input:not([type="checkbox"]):not([type="radio"]),
  textarea {
    width: 100%;
    padding: 8px 12px;
    border: 1px solid rgb(255 255 255 / 12%);
    border-radius: var(--radius-control, 12px);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 4.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 78%, rgb(var(--glass-rgb, 16 22 34) / 70%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text);
    font: inherit;
  }

  textarea {
    resize: vertical;
  }

  .gm-modal input:not([type="checkbox"]):not([type="radio"]):focus,
  textarea:focus {
    border-color: var(--accent);
  }

  :global(:root[data-theme="light"]) .toggles,
  :global(:root[data-theme="light"]) .group-card,
  :global(:root[data-theme="light"]) .editor {
    background: linear-gradient(180deg, rgb(255 255 255 / 84%) 0%, rgb(246 248 252 / 70%) 100%);
    border-color: rgb(15 23 42 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%), 0 2px 10px rgb(15 23 42 / 6%);
  }

  :global(:root[data-theme="light"]) .gm-modal input:not([type="checkbox"]):not([type="radio"]),
  :global(:root[data-theme="light"]) textarea {
    background: rgb(255 255 255 / 80%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  .preview-line {
    margin: 0;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    overflow-wrap: anywhere;
  }

  .editor-meta {
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    gap: 12px;
  }

  .cooldown-field {
    max-width: 140px;
  }

  .editor-switch {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    padding-bottom: 6px;
  }

  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }

  footer.actions {
    flex: none;
    padding: 12px 20px 16px;
    border-top: 1px solid color-mix(in srgb, var(--contour-edge) 70%, transparent);
  }

  .gm-body > *, .group-card { flex: none; }
  .error { margin: 0; overflow-wrap: anywhere; }
  .editor-meta, .list-head, .group-actions { flex-wrap: wrap; }
  .field, .toggle-copy, .meta { min-width: 0; overflow-wrap: anywhere; }
  .actions button, .group-actions button, .add-group-btn {
    min-width: 0;
    white-space: normal;
    overflow-wrap: anywhere;
    line-height: 1.2;
  }
  @container mentions (max-width: 26em) {
    .modal-head, .gm-body, footer.actions { padding: 10px 12px; }
    h2 { font-size: var(--fs-md); line-height: 1.2; }
    .actions button, .add-group-btn { font-size: var(--fs-xs); padding: 10px 8px; }
    .actions.editing button[type="submit"] { flex: 1; }
    .toggle-copy, .hint { font-size: var(--fs-xs); }
    .gm-body, .toggles, .editor, .list-head { gap: 9px; }
    .toggles, .editor, .group-card { padding: 9px; }
    .editor-meta { gap: 8px; }
  }
  @media (prefers-reduced-motion: reduce) {
    .gm-modal,
    button {
      animation: none;
      transition: none;
    }
  }
</style>
