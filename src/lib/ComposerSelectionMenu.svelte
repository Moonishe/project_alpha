<script module lang="ts">
  export type ComposerFormatAction = "bold" | "italic" | "underline" | "strike" | "code" | "spoiler" | "quote" | "link";
  export type ComposerSelectionSnapshot = { editor: HTMLTextAreaElement; start: number; end: number; isCurrent: () => boolean };
</script>

<script lang="ts">
  import { onMount } from "svelte";
  import Icon, { type IconName } from "./Icon.svelte";
  import { overlayAboveDrawerOpen } from "./overlay";
  import { portalToOverlays } from "./portal";

  let { selection, onformat, onclose, root = $bindable() }: {
    selection: ComposerSelectionSnapshot;
    onformat: (action: ComposerFormatAction) => void;
    onclose: () => void;
    root?: HTMLDivElement;
  } = $props();
  const actions: { action: ComposerFormatAction; icon: IconName; label: string; shortcut: string }[] = [
    { action: "bold", icon: "bold", label: "Жирный", shortcut: "Ctrl+B" },
    { action: "italic", icon: "italic", label: "Курсив", shortcut: "Ctrl+I" },
    { action: "underline", icon: "underline", label: "Подчёркнутый", shortcut: "Ctrl+U" },
    { action: "strike", icon: "strike", label: "Зачёркнутый", shortcut: "Ctrl+Shift+X" },
    { action: "code", icon: "code", label: "Моноширинный", shortcut: "Ctrl+Shift+M" },
    { action: "spoiler", icon: "spoiler", label: "Скрытый", shortcut: "Ctrl+Shift+H" },
    { action: "quote", icon: "quote", label: "Цитата", shortcut: "" },
    { action: "link", icon: "link", label: "Добавить ссылку", shortcut: "Ctrl+K" },
  ];
  let left = $state(8);
  let top = $state(8);
  let ready = $state(false);

  function position() {
    if (!root || !selection.editor.isConnected) return;
    const editor = selection.editor.getBoundingClientRect();
    const bounds = root.getBoundingClientRect();
    const viewport = window.visualViewport;
    const x = viewport?.offsetLeft ?? 0;
    const y = viewport?.offsetTop ?? 0;
    const width = viewport?.width ?? window.innerWidth;
    const height = viewport?.height ?? window.innerHeight;
    // The textarea is the stable anchor even when selection spans wrapped
    // lines. Clamp both axes for split panes, text scaling and touch keyboard.
    left = Math.max(x + 8, Math.min(editor.left + (editor.width - bounds.width) / 2, x + width - bounds.width - 8));
    const above = editor.top - bounds.height - 8;
    top = Math.max(y + 8, Math.min(above >= y + 8 ? above : editor.bottom + 8, y + height - bounds.height - 8));
    ready = true;
  }

  function keydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat || overlayAboveDrawerOpen(root)) return;
    const target = event.target as Node | null;
    const owned = target === selection.editor || !!(target && root?.contains(target));
    if (!owned) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      const editor = selection.editor;
      const caret = editor.selectionDirection === "backward" ? editor.selectionStart : editor.selectionEnd;
      if (editor.isConnected) { editor.focus({ preventScroll: true }); editor.setSelectionRange(caret, caret); }
      onclose();
      return;
    }
    const buttons = root ? Array.from(root.querySelectorAll<HTMLButtonElement>("button")) : [];
    if (event.altKey && event.key === "F10" && target === selection.editor) {
      event.preventDefault(); event.stopImmediatePropagation(); buttons[0]?.focus();
    } else if (target && root?.contains(target) && ["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
      event.preventDefault(); event.stopImmediatePropagation();
      const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (at + (event.key === "ArrowLeft" ? -1 : 1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    }
  }

  onMount(() => {
    position();
    const outside = (event: Event) => {
      const target = event.target as Node | null;
      if (target && !root?.contains(target) && target !== selection.editor) onclose();
    };
    const scroll = (event: Event) => { if (!(event.target instanceof Node && root?.contains(event.target))) onclose(); };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("scroll", scroll, true);
    window.addEventListener("resize", onclose);
    window.visualViewport?.addEventListener("resize", onclose);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("scroll", scroll, true);
      window.removeEventListener("resize", onclose);
      window.visualViewport?.removeEventListener("resize", onclose);
    };
  });
  $effect(() => { void selection; if (root) position(); });
</script>

<svelte:window onkeydowncapture={keydown} />

<div class="composer-selection-menu glass-surface" bind:this={root} use:portalToOverlays style:left={`${left}px`} style:top={`${top}px`} class:ready role="toolbar" aria-label="Форматирование выделения (Alt+F10)" onfocusout={event => { const next = event.relatedTarget as Node | null; if (next !== selection.editor && (!next || !root?.contains(next))) onclose(); }}>
  {#each actions as item (item.action)}
    <button type="button" aria-label={item.label} title={item.shortcut ? `${item.label} (${item.shortcut})` : item.label} onpointerdown={event => event.preventDefault()} onmousedown={event => event.preventDefault()} onclick={() => { if (selection.isCurrent()) onformat(item.action); else onclose(); }}><Icon name={item.icon} size={16} /></button>
  {/each}
</div>

<style>
  .composer-selection-menu {
    position: fixed;
    z-index: var(--z-menu, 70);
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 2px;
    width: max-content;
    max-width: calc(100vw - 16px);
    padding: 5px;
    border: 1px solid var(--contour-edge);
    border-radius: 14px;
    background: var(--glass-bg-elevated);
    box-shadow: var(--glass-shadow);
    pointer-events: auto;
    visibility: hidden;
  }
  .composer-selection-menu.ready { visibility: visible; animation: sel-menu-in var(--dur-ui, 155ms) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) backwards; }
  @keyframes sel-menu-in { from { opacity: 0; transform: translateY(4px) scale(0.97); } to { opacity: 1; transform: none; } }
  button { display: grid; place-items: center; width: 34px; height: 34px; padding: 0; border: 1px solid transparent; border-radius: 9px; color: var(--text); background: transparent; cursor: pointer; transition: background-color 120ms ease; }
  button:hover { background: var(--hover-quiet, color-mix(in srgb, var(--text) 7%, transparent)); }
  button:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"])) .composer-selection-menu.ready { animation-duration: 0s !important; }
  :global(:root[data-reduced-motion="true"]) button, :global(:root[data-eco="true"]) button { transition: none; }
  @media (prefers-reduced-motion: reduce) { .composer-selection-menu.ready { animation-duration: 0s !important; } button { transition: none; } }
  @media (forced-colors: active) { .composer-selection-menu { background: Canvas; border-color: ButtonText; } }
</style>
