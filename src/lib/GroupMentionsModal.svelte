<script lang="ts">
  import { onMount } from "svelte";
  import {
    loadGroupMentions,
    parseUsernames,
    saveGroupMentions,
    type GroupMentionsConfig,
    type MentionGroup,
  } from "./groupMentions";
  import Icon from "./Icon.svelte";
  import { floatingWindow } from "./floatingWindow";
  import { liquidGlass, squish } from "./liquidGlass";

  let { onclose }: { onclose: () => void } = $props();

  let box = $state<HTMLDivElement>();
  let invoker: HTMLElement | null = null;
  let config = $state<GroupMentionsConfig>(loadGroupMentions());

  // Editor state for creating or editing a mention group.
  let editingId = $state<string | null>(null);
  let draftTrigger = $state("");
  let draftUsers = $state("");
  let draftCooldown = $state(30);
  let draftEnabled = $state(true);
  let formError = $state("");

  const parsedPreview = $derived(parseUsernames(draftUsers));

  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    box?.focus();
    return () => {
      if (invoker?.isConnected) invoker.focus();
    };
  });

  function trapTab(event: KeyboardEvent) {
    if (!box) return;
    const items = [
      ...box.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      ),
    ];
    if (items.length === 0) {
      event.preventDefault();
      box.focus();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    const outside = active === box || !box.contains(active);
    if (event.shiftKey && (active === first || outside)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || outside)) {
      event.preventDefault();
      first.focus();
    }
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      onclose();
    } else if (event.key === "Tab") {
      trapTab(event);
    }
  }

  function persist(next: GroupMentionsConfig) {
    config = next;
    saveGroupMentions(next);
  }

  function toggleEnabled() {
    persist({ ...config, enabled: !config.enabled });
  }

  function toggleGroupsOnly() {
    persist({ ...config, groupsOnly: !config.groupsOnly });
  }

  function startNew() {
    editingId = "__new__";
    draftTrigger = "";
    draftUsers = "";
    draftCooldown = 30;
    draftEnabled = true;
    formError = "";
  }

  function startEdit(group: MentionGroup) {
    editingId = group.id;
    draftTrigger = group.trigger;
    draftUsers = group.usernames.map((u) => `@${u}`).join(", ");
    draftCooldown = group.cooldownSec;
    draftEnabled = group.enabled;
    formError = "";
  }

  function cancelEdit() {
    editingId = null;
    formError = "";
  }

  function saveGroup(event: SubmitEvent) {
    event.preventDefault();
    const trigger = draftTrigger.trim().replace(/^[@/]+/, "");
    const usernames = parseUsernames(draftUsers);
    if (!trigger) {
      formError = "Укажите слово-триггер (например, команда или all).";
      return;
    }
    if (usernames.length === 0) {
      formError = "Добавьте хотя бы один корректный @username.";
      return;
    }
    const cooldownSec = Number.isFinite(Number(draftCooldown))
      ? Math.max(0, Math.floor(Number(draftCooldown)))
      : 0;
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
      persist({ ...config, groups: [...config.groups, created] });
    } else if (editingId) {
      persist({
        ...config,
        groups: config.groups.map((g) =>
          g.id === editingId
            ? { ...g, trigger, usernames, cooldownSec, enabled: draftEnabled }
            : g,
        ),
      });
    }
    editingId = null;
    formError = "";
  }

  function toggleGroupItem(id: string) {
    persist({
      ...config,
      groups: config.groups.map((g) => (g.id === id ? { ...g, enabled: !g.enabled } : g)),
    });
  }

  function removeGroup(id: string) {
    if (editingId === id) editingId = null;
    persist({
      ...config,
      groups: config.groups.filter((g) => g.id !== id),
    });
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="backdrop" onclick={onclose} role="presentation"></div>
<div
  class="modal glass-panel gm-modal"
  role="dialog"
  aria-modal="true"
  aria-label="Групповые упоминания"
  tabindex="-1"
  bind:this={box}
  use:floatingWindow={{ key: "group-mentions", minWidth: 400, minHeight: 340 }}
  use:liquidGlass={{ radius: 22, tier: "panel" }}
>
  <header class="modal-head">
    <h2>Групповые упоминания</h2>
    <button
      type="button"
      class="close-btn"
      onclick={onclose}
      aria-label="Закрыть"
      use:squish={{ dragPull: true, scale: 0.94 }}
    >
      <Icon name="close" size={16} />
    </button>
  </header>

  <p class="dim hint">
    Слово-триггер при отправке автоматически заменяется на список @username участников.
  </p>

  <div class="toggles">
    <div class="toggle-row">
      <div class="toggle-copy">
        <span>Включить групповые упоминания</span>
        <span class="dim sub">Раскрывать настроенные команды при отправке</span>
      </div>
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
      <div class="toggle-copy">
        <span>Только в группах</span>
        <span class="dim sub">Выключите, чтобы триггеры работали и в личных диалогах</span>
      </div>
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

  {#if editingId !== null}
    <form class="editor" onsubmit={saveGroup}>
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

      {#if formError}
        <p class="error" role="alert">{formError}</p>
      {/if}

      <div class="editor-actions">
        <button
          type="button"
          class="ghost"
          onclick={cancelEdit}
          use:squish={{ dragPull: true, scale: 0.94 }}
        >Отмена</button>
        <button type="submit" use:squish={{ dragPull: true, scale: 0.94 }}>Сохранить группу</button>
      </div>
    </form>
  {:else}
    <div class="list-head">
      <span>Группы ({config.groups.length})</span>
      <button type="button" onclick={startNew} use:squish={{ dragPull: true, scale: 0.94 }}>+ Добавить группу</button>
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
              onclick={() => startEdit(group)}
              use:squish={{ dragPull: true, scale: 0.94 }}
            >
              Изменить
            </button>
            <button
              type="button"
              class="ghost small-btn danger-btn"
              onclick={() => removeGroup(group.id)}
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

  <div class="actions">
    <button
      type="button"
      class="ghost"
      onclick={onclose}
      use:squish={{ dragPull: true, scale: 0.94 }}
    >Закрыть</button>
  </div>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 50);
    background: var(--scrim);
  }

  .gm-modal {
    position: fixed;
    inset: 50% auto auto 50%;
    z-index: calc(var(--z-modal, 50) + 1);
    width: min(460px, calc(100% - 24px));
    max-height: calc(100dvh - 32px);
    overflow-y: auto;
    transform: translate(-50%, -50%);
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 20px;
    border-radius: var(--radius-sheet, 22px);
    color: var(--text);
  }

  .modal-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  h2 {
    margin: 0;
    font-size: calc(18px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .close-btn {
    flex: none;
    width: 32px;
    height: 32px;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 1px solid transparent;
    border-radius: var(--radius-pill, 9999px);
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
    transition: background 140ms ease, border-color 140ms ease, color 140ms ease, box-shadow 140ms ease;
  }

  .close-btn:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 10%) 0%, rgb(255 255 255 / 2.5%) 100%),
      color-mix(in srgb, var(--bg-hover) 76%, rgb(16 21 30 / 68%));
    border-color: rgb(255 255 255 / 16%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 12%);
    color: var(--text);
  }

  .gm-modal :is(input:not([type="checkbox"]):not([type="radio"]), textarea, button:not(.close-btn):not(.chip):not(.pill):not(.os-switch)) {
    border-radius: var(--radius-control, 12px);
  }

  .hint {
    margin: 0;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .toggles {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 12px;
    border-radius: 14px;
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
    display: flex;
    flex-direction: column;
    gap: 1px;
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
  }

  .sub {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
  }

  .list-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .group-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .group-card {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px 12px;
    border-radius: 14px;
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
    gap: 10px;
  }

  .group-title {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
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
    gap: 6px;
  }

  .small-btn {
    padding: 5px 10px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  .danger-btn {
    color: var(--danger);
  }

  .empty-note {
    margin: 0;
    padding: 14px;
    text-align: center;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .editor {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px;
    border-radius: 14px;
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-raised) 80%, rgb(12 16 24 / 72%));
    border: 1px solid rgb(255 255 255 / 11%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 9%),
      0 4px 14px rgb(0 0 0 / 16%);
  }

  textarea {
    width: 100%;
    padding: 9px 11px;
    border: 1px solid rgb(255 255 255 / 12%);
    border-radius: var(--radius-control, 12px);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 4.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 78%, rgb(10 14 22 / 70%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text);
    font: inherit;
    resize: vertical;
  }

  textarea:focus {
    border-color: var(--accent);
  }

  :global(:root[data-theme="light"]) .close-btn:hover {
    background: rgb(255 255 255 / 86%);
    border-color: rgb(15 23 42 / 14%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 95%), 0 2px 6px rgb(15 23 42 / 8%);
    color: var(--text);
  }

  :global(:root[data-theme="light"]) .toggles,
  :global(:root[data-theme="light"]) .group-card,
  :global(:root[data-theme="light"]) .editor {
    background: linear-gradient(180deg, rgb(255 255 255 / 84%) 0%, rgb(246 248 252 / 70%) 100%);
    border-color: rgb(15 23 42 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%), 0 2px 10px rgb(15 23 42 / 6%);
  }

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

  .editor-actions,
  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }
</style>
