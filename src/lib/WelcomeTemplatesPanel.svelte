<script lang="ts">
  import { tick } from "svelte";
  import { invoke } from "@tauri-apps/api/core";
  import Icon from "./Icon.svelte";
  import { accountJobIsCurrent, describeError, errorCode, startAccountJob } from "./ipc";
  import type { WelcomeTemplate } from "./welcomeMessages";

  let { slot, peerId }: { slot: string; peerId: number } = $props();
  let expanded = $state(false);
  let rows = $state.raw<WelcomeTemplate[] | null>(null);
  let loading = $state(false);
  let busy = $state(false);
  let error = $state("");
  let editor = $state<{ id: number | null; text: string; slot: string; peerId: number } | null>(null);
  let confirming = $state<number | null>(null);
  let generation = 0;
  let toggleButton = $state<HTMLButtonElement>();
  let editorField = $state<HTMLTextAreaElement>();
  let cancelButton = $state<HTMLButtonElement>();
  let editButton: HTMLButtonElement | null = null;

  $effect(() => {
    if (editorField) editorField.focus();
    else if (cancelButton) cancelButton.focus();
  });

  export function cancelAction(): boolean {
    if (!expanded || (!editor && confirming === null)) return false;
    if (busy || loading) return true;
    confirming = null;
    editor = null;
    const anchor = editButton;
    editButton = null;
    const gen = generation;
    void tick().then(() => {
      if (gen !== generation) return;
      if (anchor?.isConnected) anchor.focus();
      else toggleButton?.focus();
    });
    return true;
  }
  let visit: ReturnType<typeof startAccountJob>;
  $effect(() => {
    editButton = null;
    visit = startAccountJob(slot);
    void peerId;
    ++generation;
    expanded = false;
    rows = null;
    loading = false;
    busy = false;
    error = "";
    editor = null;
    confirming = null;
    return () => {
      ++generation;
    };
  });

  function operation() {
    const account = visit;
    const peer = peerId;
    const gen = generation;
    return {
      target: { slot: account.slot, peerId: peer },
      current: () => gen === generation && slot === account.slot && peer === peerId && accountJobIsCurrent(account),
    };
  }

  function explain(reason: unknown) {
    if (errorCode(reason) === "CHAT_ADMIN_REQUIRED") {
      rows = null;
      editor = null;
      confirming = null;
      return "У вас нет права управлять приветственными сообщениями.";
    }
    return describeError(reason);
  }

  async function load() {
    const request = operation();
    if (!request.current()) return;
    loading = true;
    error = "";
    try {
      const current = await invoke<WelcomeTemplate[]>("welcome_templates", request.target);
      if (request.current()) rows = current;
    } catch (reason) {
      if (request.current()) error = explain(reason);
    } finally {
      if (request.current()) loading = false;
    }
  }

  function toggle() {
    expanded = !expanded;
    // Folding a section is reversible. A draft stays scoped to this visit.
    if (editor) return;
    ++generation;
    rows = null;
    loading = false;
    busy = false;
    error = "";
    editor = null;
    confirming = null;
    if (expanded) void load();
  }

  async function mutate(command: string, payload: { id: number | null; text?: string }) {
    if (loading || busy) return;
    if (command === "welcome_template_save" && editor && (editor.slot !== slot || editor.peerId !== peerId)) return;
    const request = operation();
    if (!request.current()) return;
    error = "";
    busy = true;
    try {
      await invoke(command, { ...request.target, ...payload });
      if (!request.current()) return;
      editor = null;
      confirming = null;
      // The write already succeeded. Refresh errors must not leave the editor
      // open with a retry button that could create a second template.
      await load();
    } catch (reason) {
      if (request.current()) error = explain(reason);
    } finally {
      if (request.current()) busy = false;
    }
  }
</script>

<section class="templates">
  <button type="button" bind:this={toggleButton} class="toggle" aria-expanded={expanded} onclick={toggle} disabled={busy}>
    <Icon name="chat" size={18} />
    <span>Приветственные сообщения</span>
    <small>{expanded ? "Скрыть" : "Показать"}</small>
  </button>
  {#if expanded}
    <div class="body">
      {#if loading}<p role="status">Загрузка…</p>{/if}
      {#if error}<p class="error" role="alert">{error}</p>{/if}
      {#if rows?.length}
        <ul>
          {#each rows as row (row.id)}
            <li>
              {#if row.text}<p class="text">{row.text}</p>{/if}
              {#if row.hasExtraContent}<p class="detail">Содержит вложения или форматирование</p>{/if}
              <div class="actions">
                {#if confirming === row.id}
                  <button type="button" class="danger" disabled={busy || loading} onclick={() => void mutate("welcome_template_delete", { id: row.id })}>Подтвердить удаление</button>
                  <button type="button" bind:this={cancelButton} disabled={busy} onclick={cancelAction}>Отмена</button>
                {:else}
                  {#if row.editable}
                    <button type="button" disabled={busy || loading || !!editor || confirming !== null}
                      onclick={(event) => { editButton = event.currentTarget; editor = { id: row.id, text: row.text, slot, peerId }; }}>Изменить</button>
                  {/if}
                  <button type="button" class="danger" disabled={busy || loading || !!editor || confirming !== null}
                    onclick={() => { editButton = null; confirming = row.id; }}>Удалить</button>
                {/if}
              </div>
            </li>
          {/each}
        </ul>
      {:else if rows && !loading}
        <p>Приветственных сообщений пока нет.</p>
      {/if}
      {#if editor}
        <form onsubmit={(event) => { event.preventDefault(); if (editor) void mutate("welcome_template_save", { id: editor.id, text: editor.text }); }}>
          <label for="welcome-template-text">Текст для новых участников</label>
          <textarea bind:this={editorField} id="welcome-template-text" rows="3" maxlength="4096" bind:value={editor.text} disabled={busy} required></textarea>
          <div class="actions">
            <button type="submit" disabled={busy || !editor.text.trim()}>Сохранить</button>
            <button type="button" disabled={busy} onclick={cancelAction}>Отмена</button>
          </div>
        </form>
      {:else if rows && confirming === null}
        <button type="button" disabled={busy || loading} onclick={() => { editButton = null; editor = { id: null, text: "", slot, peerId }; }}>Добавить сообщение</button>
      {/if}
      {#if error && !loading && !busy}
        <button type="button" onclick={() => void load()}>Обновить список</button>
      {/if}
    </div>
  {/if}
</section>

<style>
  .templates { margin: 0 var(--info-gutter, 0) 12px; border: 1px solid var(--contour-edge); background: var(--bg-input); border-radius: var(--radius-control, 12px); overflow-wrap: anywhere; }
  button { border: 0; background: transparent; color: var(--accent); cursor: pointer; font: inherit; padding: 6px 10px; border-radius: 8px; }
  button:disabled { opacity: 0.6; cursor: default; }
  .toggle {
    width: 100%; padding: 11px 12px; display: flex; align-items: center; gap: 10px;
    border-radius: inherit; color: var(--text); text-align: left;
  }
  .toggle:hover { background: color-mix(in srgb, var(--text) 7%, transparent); }
  .toggle > span { min-width: 0; overflow-wrap: anywhere; }
  small { margin-inline-start: auto; }
  @container profile-panel (max-width: 25em) {
    .toggle { display: grid; grid-template-columns: auto minmax(0, 1fr); row-gap: 2px; }
    small { grid-column: 2; margin-inline-start: 0; color: var(--accent); }
  }
  .body { padding: 2px 12px 12px; color: var(--text-dim); font-size: calc(13px * var(--text-scale, var(--scale, 1))); }
  p, ul { margin: 0; }
  ul { list-style: none; padding: 0; }
  li { padding: 8px 0; overflow-wrap: anywhere; }
  li + li { border-top: 1px solid color-mix(in srgb, currentColor 16%, transparent); }
  .text { color: var(--text); white-space: pre-wrap; }
  .detail { margin-top: 3px; }
  .actions { display: flex; flex-wrap: wrap; gap: 10px; }
  .danger, .error { color: var(--danger); }
  form { display: grid; gap: 6px; margin-top: 8px; }
  textarea {
    min-width: 0; resize: vertical; padding: 8px; color: var(--text); font: inherit;
    background: var(--bg-input); border: 1px solid var(--border); border-radius: 8px;
  }
</style>
