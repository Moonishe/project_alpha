<script lang="ts">
  import Icon from "./Icon.svelte";
  import { CODE_LANGUAGES, tokenizeCodeBlock } from "./codeHighlight";
  import { settings } from "./settings.svelte";

  let { text, language = "", spoilerId }: { text: string; language?: string; spoilerId?: number } = $props();
  let chosen = $state("");
  let copyStatus = $state<"idle" | "copied" | "failed">("idle");
  let copySeq = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => {
    void text;
    chosen = language.trim().toLowerCase();
    return resetCopy;
  });
  function resetCopy() {
    ++copySeq;
    clearTimeout(timer);
    copyStatus = "idle";
  }
  const tokens = $derived(settings.codeSyntaxHighlight && chosen !== "plain" ? tokenizeCodeBlock(text, chosen) : [{ kind: "plain", text }]);
  // Keep the original Telegram alias as a stable option. Removing that option
  // while handling change can reset the browser's selectedIndex to Auto.
  const original = $derived(language.trim().toLowerCase());
  const unknown = $derived(original && !CODE_LANGUAGES.includes(original) ? original : "");
  async function copy(event: MouseEvent) {
    event.stopPropagation();
    resetCopy();
    const seq = copySeq;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(text);
      if (seq !== copySeq) return;
      copyStatus = "copied";
    } catch {
      if (seq !== copySeq) return;
      copyStatus = "failed";
    }
    timer = setTimeout(resetCopy, 1800);
  }
</script>

<span class="pre code-block" dir="ltr">
  <span class="code-toolbar">
    <select aria-label="Язык кода" value={chosen} onchange={(event) => { chosen = event.currentTarget.value; }}>
      <option value="">Авто</option>
      <option value="plain">Без подсветки</option>
      {#if unknown}<option value={unknown}>{unknown}</option>{/if}
      {#each CODE_LANGUAGES as lang, i (i)}<option value={lang}>{lang}</option>{/each}
    </select>
    <button type="button" class="pre-copy-btn ui-hit-target" data-spoiler-id={spoilerId} aria-label="Копировать код" title="Копировать код" onclick={copy}>
      <Icon name={copyStatus === "copied" ? "check-circle" : "copy"} size={13} tone="solid" />
    </button>
    <span class="copy-status" role="status">{copyStatus === "copied" ? "Скопировано" : copyStatus === "failed" ? "Не удалось скопировать" : ""}</span>
  </span>
  <span class="code-body">{#each tokens as token, i (i)}{#if token.kind === "plain"}{token.text}{:else}<span class="tok-{token.kind}">{token.text}</span>{/if}{/each}</span>
</span>

<style>
  .code-block { display: block; max-width: 100%; margin: 4px 0; border-radius: var(--radius-sm, 10px); background: color-mix(in srgb, currentColor 8%, transparent); box-shadow: inset 0 0 0 1px color-mix(in srgb, currentColor 10%, transparent); font-family: "Cascadia Mono", Consolas, "DejaVu Sans Mono", monospace; font-size: 0.92em; unicode-bidi: isolate; }
  .code-toolbar { display: flex; align-items: center; gap: 6px; padding: 4px 6px; white-space: normal; font-family: var(--font-ui, inherit); }
  select { max-width: min(160px, 60%); min-width: 0; border: 0; border-radius: 4px; background: var(--bg-raised); color: inherit; font: inherit; font-size: 0.85em; cursor: pointer; }
  .pre-copy-btn { flex: none; display: grid; place-items: center; width: 26px; height: 26px; border: 0; border-radius: 6px; background: color-mix(in srgb, currentColor 12%, transparent); color: inherit; cursor: pointer; }
  select:focus-visible, button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .copy-status { font-size: 0.8em; white-space: normal; }
  .code-body { display: block; padding: 4px 10px 10px; overflow-x: auto; max-width: 100%; white-space: pre; scrollbar-width: thin; tab-size: 4; }
  .tok-kw { color: #c084fc; }
  .tok-str { color: #4ade80; }
  .tok-num { color: #fb923c; }
  .tok-cmt { color: var(--text-dim); font-style: italic; }
  .tok-fn, .tok-type { color: #60a5fa; }
  .tok-attr { color: var(--accent); }
  .tok-op, .tok-punct { color: inherit; }
  :global(:root[data-theme="light"]) .tok-kw { color: #7e22ce; }
  :global(:root[data-theme="light"]) .tok-str { color: #15803d; }
  :global(:root[data-theme="light"]) .tok-num { color: #c2410c; }
  :global(:root[data-theme="light"]) .tok-fn, :global(:root[data-theme="light"]) .tok-type { color: #1d4ed8; }
</style>
