<script lang="ts">
  import { onMount, tick, untrack } from "svelte";
  import { trapFocusInContainer } from "./overlay";
  import { describeError } from "./ipc";
  import Icon from "./Icon.svelte";

  let { initial, onsend, onclose }: {
    initial: string;
    onsend: (markdown: string) => Promise<void>;
    onclose: (markdown: string) => void;
  } = $props();

  const limit = 32_768;
  let markdown = $state(untrack(() => initial));
  let field = $state<HTMLTextAreaElement>();
  let panel = $state<HTMLElement>();
  let busy = $state(false);
  let error = $state("");

  onMount(() => {
    const invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    field?.focus();
    return () => {
      if (invoker?.isConnected) invoker.focus();
    };
  });

  async function insert(before: string, after = "") {
    const start = field?.selectionStart ?? markdown.length;
    const end = field?.selectionEnd ?? start;
    const value = markdown.slice(0, start) + before + markdown.slice(start, end) + after + markdown.slice(end);
    if (value.length > limit) return;
    markdown = value;
    await tick();
    field?.focus();
    field?.setSelectionRange(start + before.length, end + before.length);
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (busy || !markdown.trim() || markdown.length > limit) return;
    busy = true;
    error = "";
    try { await onsend(markdown); }
    catch (err) { error = describeError(err); }
    finally { busy = false; }
  }

  function keydown(event: KeyboardEvent) {
    if (document.querySelector('.lock-overlay, .security-curtain, [role="alertdialog"]')) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!busy) onclose(markdown);
    } else if (event.key === "Tab") {
      trapFocusInContainer(event, panel);
    }
  }
</script>

<svelte:window onkeydowncapture={keydown} />
<div class="modal rich-editor" role="dialog" aria-modal="true" aria-label="Редактор сообщения" bind:this={panel}>
  <button type="button" class="editor-backdrop" tabindex="-1" aria-label="Закрыть редактор" onclick={() => !busy && onclose(markdown)}></button>
  <form class="glass-panel-static" onsubmit={submit}>
    <header>
      <h2>Форматированное сообщение</h2>
      <button type="button" class="sheet-close-btn" aria-label="Закрыть" disabled={busy} onclick={() => onclose(markdown)}><Icon name="close" size={16} /></button>
    </header>
    <div class="tools" aria-label="Форматирование">
      <button type="button" disabled={busy} onclick={() => void insert("**", "**")}><strong>Жирный</strong></button>
      <button type="button" disabled={busy} onclick={() => void insert("_", "_")}><em>Курсив</em></button>
      <button type="button" disabled={busy} onclick={() => void insert("\n## ")}>Заголовок</button>
      <button type="button" disabled={busy} onclick={() => void insert("\n- ")}>Список</button>
      <button type="button" disabled={busy} onclick={() => void insert("`", "`")}>Код</button>
    </div>
    <textarea aria-label="Текст Markdown" maxlength={limit} rows="9" bind:this={field} bind:value={markdown} disabled={busy}></textarea>
    {#if error}<div class="editor-error" role="alert">{error}</div>{/if}
    <footer>
      <span>{markdown.length.toLocaleString("ru-RU")} / {limit.toLocaleString("ru-RU")}</span>
      <button type="submit" disabled={busy || !markdown.trim() || markdown.length > limit}>{busy ? "Отправка…" : "Отправить"}</button>
    </footer>
  </form>
</div>

<style>
  .rich-editor { position: fixed; inset: 0; z-index: calc(var(--z-modal, 50) + 1); display: grid; place-items: center; padding: 14px; }
  .editor-backdrop { position: absolute; inset: 0; border: 0; border-radius: 0; background: var(--scrim, rgb(0 0 0 / 45%)); animation: ui-backdrop-in calc(170ms * var(--anim-speed-scale, 1)) ease both; }
  form {
    position: relative; z-index: 1; display: grid; gap: 12px; width: min(100%, 560px);
    max-height: 100%; overflow: auto; overscroll-behavior: contain; padding: 16px; border-radius: var(--radius-sheet, 20px);
    color: var(--text);
    animation: ui-dialog-in calc(210ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }
  header, footer { display: flex; gap: 10px; align-items: center; justify-content: space-between; }
  h2 { margin: 0; font-size: calc(16px * var(--text-scale, var(--scale, 1))); }
  .tools { display: flex; flex-wrap: wrap; gap: 5px; }
  button:not(.sheet-close-btn):not(.editor-backdrop) { padding: 5px 10px; color: inherit; background: var(--field-bg, transparent); border: 1px solid var(--contour-edge); border-radius: var(--radius-control, 10px); cursor: pointer; transition: background-color 140ms ease, filter 140ms ease, opacity 140ms ease, transform 110ms ease; }
  button:not(.sheet-close-btn):not(.editor-backdrop):hover:not(:disabled) { background: var(--bg-hover); }
  button:not(.sheet-close-btn):not(.editor-backdrop):active:not(:disabled) { transform: scale(0.97); }
  button:not(.sheet-close-btn):not(.editor-backdrop):disabled { opacity: 0.5; cursor: default; }
  textarea {
    box-sizing: border-box; min-width: 0; width: 100%; min-height: 90px; max-height: 40dvh; resize: vertical;
    padding: 9px 10px; color: inherit; background: var(--field-bg, var(--bg-input)); border: 1px solid var(--contour-edge);
    border-radius: var(--radius-control, 10px); box-shadow: var(--field-inset); font-family: var(--font-mono, "Cascadia Mono", Consolas, monospace); font-size: calc(13px * var(--text-scale, var(--scale, 1))); line-height: 1.5;
    transition: border-color 140ms ease;
  }
  textarea:focus-visible { outline: 2px solid var(--focus-ring, var(--accent)); outline-offset: 1px; border-color: var(--accent); }
  footer span { color: var(--text-dim); font-size: calc(12px * var(--text-scale, var(--scale, 1))); }
  footer button:not(:disabled) { background: var(--accent); border-color: transparent; color: var(--accent-text, #111); font-weight: 600; }
  footer button:hover:not(:disabled) { background: var(--accent); filter: brightness(1.06); }
  .editor-error { color: var(--danger, #f49898); }
  :global(:root[data-reduced-motion="true"]) .rich-editor,
  :global(:root[data-reduced-motion="true"]) .editor-backdrop,
  :global(:root[data-reduced-motion="true"]) form {
    animation: none !important;
    transition: none !important;
  }
  @media (prefers-reduced-motion: reduce) {
    .rich-editor,
    .editor-backdrop,
    form {
      animation: none !important;
      transition: none !important;
    }
  }
</style>
