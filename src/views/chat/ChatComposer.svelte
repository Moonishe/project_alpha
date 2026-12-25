<script lang="ts">
  import ComposerMarkdownOverlay from "../../lib/ComposerMarkdownOverlay.svelte";
  let { field = $bindable(), value = $bindable(""), composing = $bindable(false),
    disabled = false, highlight = false, oninput, onselection, onblur, onpaste, onkeydown, oncontextmenu }: {
    field?: HTMLTextAreaElement; value: string; composing?: boolean; disabled?: boolean; highlight?: boolean;
    oninput?: () => void; onselection?: (selection: { start: number; end: number; composing: boolean }) => void; onblur?: (event: FocusEvent) => void;
    onpaste?: (event: ClipboardEvent) => void; onkeydown?: (event: KeyboardEvent) => void;
    oncontextmenu?: (event: MouseEvent) => void;
  } = $props();
  // Selection and IME stay local to this input; scrolling the timeline does
  // not subscribe to selection offsets or composition updates.
  function selection() {
    if (!field) return;
    onselection?.({ start: field.selectionStart, end: field.selectionEnd, composing });
  }
  function inputChanged() {
    oninput?.();
  }
</script>

<div class="composer-field">
  {#if highlight}<ComposerMarkdownOverlay {field} text={value} {composing} />{/if}
  <textarea bind:this={field} bind:value oninput={inputChanged}
    oncompositionstart={() => { composing = true; selection(); }}
    oncompositionend={() => { composing = false; selection(); }}
    onselect={selection} onmouseup={selection} onkeyup={selection} onfocus={selection}
    {onblur} {onpaste} {onkeydown} {oncontextmenu} {disabled}
    rows="1" aria-label="Сообщение" placeholder="Сообщение" maxlength={Math.max(4096, value.length)}></textarea>
</div>
{#if value.length >= 3500}
  <span class="composer-counter near" class:danger={value.length >= 3950} aria-hidden="true">{value.length}/4096</span>
{/if}

<style>
  .composer-field { position: relative; flex: 1; min-width: 0; }

  textarea {
    position: relative;
    display: block;
    width: 100%;
    box-sizing: border-box;
    flex: 1;
    min-width: 0;
    min-height: 40px;
    max-height: 140px;
    padding: 9px 6px;
    resize: none;
    field-sizing: content;
    background: transparent;
    border: none;
    border-radius: 18px;
    color: var(--text);
    font: inherit;
    outline: none;
    scrollbar-width: thin;
    scrollbar-color: var(--contour-edge) transparent;
  }

  textarea::placeholder {
    white-space: nowrap;
  }


  .composer-counter {
    flex: none;
    align-self: flex-end;
    display: flex;
    align-items: center;
    min-height: 40px;
    white-space: nowrap;
    padding: 0 4px;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-variant-numeric: tabular-nums;
    color: var(--text-dim);
  }

  .composer-counter.near {
    color: #f59e0b;
  }

  :global(:root[data-theme="light"]) .composer-counter.near:not(.danger) {
    color: #b45309;
  }

  .composer-counter.danger {
    color: var(--danger);
    font-weight: 600;
  }


  @container chat-composer (max-width: 500px) { .composer-counter { margin-left: auto; font-size: calc(11px * min(var(--text-scale, var(--scale, 1)), 1.35)); } }
  @container chat-composer (max-width: calc(182px + 7em)) { .composer-field { order: -1; flex: 1 1 100%; } }
  @container chat-composer (max-width: calc(282px + 7em)) {
    textarea { max-height: min(140px, 21vh); }
    .composer-field:has(+ .composer-counter) { order: -1; flex: 1 1 100%; }
  }
</style>
