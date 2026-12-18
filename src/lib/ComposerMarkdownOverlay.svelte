<script lang="ts">
  import { composerMarkdownRuns } from "./composerMarkdown";
  import { settings } from "./settings.svelte";
  import { currentTheme } from "./theme";

  let { field, text, composing = false }: { field?: HTMLTextAreaElement; text: string; composing?: boolean } = $props();
  let metrics = $state("");
  let scrollTop = $state(0);
  let scrollLeft = $state(0);
  let scrollFrame = 0;
  const runs = $derived(composerMarkdownRuns(text));
  const copiedMetrics = ["font-family", "font-size", "font-weight", "font-style", "line-height", "letter-spacing", "word-spacing",
    "padding-top", "padding-right", "padding-bottom", "padding-left", "text-align", "text-indent", "direction", "tab-size", "word-break", "overflow-wrap"];

  function syncMetrics(editor: HTMLTextAreaElement) {
    const css = getComputedStyle(editor);
    // Copy computed values, including text-scale and OS font fallback. No
    // decorated span may change font, weight, spacing, or wrapping.
    metrics = [
      `width:${editor.clientWidth}px`, `height:${editor.clientHeight}px`,
      ...copiedMetrics.map(name => `${name}:${css.getPropertyValue(name)}`),
    ].join(";");
  }

  function syncScroll(editor: HTMLTextAreaElement) {
    scrollTop = editor.scrollTop;
    scrollLeft = editor.scrollLeft;
  }

  function scheduleScrollSync(editor: HTMLTextAreaElement) {
    if (scrollFrame) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      if (editor.isConnected) syncScroll(editor);
    });
  }

  $effect(() => {
    const editor = field;
    if (!editor) return;
    const sync = () => syncMetrics(editor);
    const syncScrollOnFrame = () => scheduleScrollSync(editor);
    sync();
    syncScroll(editor);
    editor.addEventListener("scroll", syncScrollOnFrame, { passive: true });
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(sync) : null;
    observer?.observe(editor);
    document.fonts?.addEventListener("loadingdone", sync);
    window.addEventListener("resize", sync, { passive: true });
    return () => {
      observer?.disconnect();
      document.fonts?.removeEventListener("loadingdone", sync);
      editor.removeEventListener("scroll", syncScrollOnFrame);
      window.removeEventListener("resize", sync);
      if (scrollFrame) cancelAnimationFrame(scrollFrame);
      scrollFrame = 0;
    };
  });
  // Text-scale changes can alter metrics without changing the textarea size.
  $effect(() => {
    void $currentTheme;
    void settings.textScalePct;
    if (field) syncMetrics(field);
  });
  // Text edits can clamp the textarea scroll offset without firing scroll.
  $effect(() => {
    void text;
    if (field) syncScroll(field);
  });
</script>

<div class="composer-markdown-overlay" class:composing style={metrics} aria-hidden="true" inert>
  <div class="markup-runs" style:transform={`translate(${-scrollLeft}px, ${-scrollTop}px)`}>{#each runs as run, i (i)}<span class={run.kind}>{run.text}</span>{/each}{text.endsWith("\n") ? "\u200b" : ""}</div>
</div>

<style>
  .composer-markdown-overlay {
    position: absolute;
    inset: 0 auto auto 0;
    box-sizing: border-box;
    overflow: hidden;
    pointer-events: none;
    color: transparent;
    border: 0;
    border-radius: 18px;
    white-space: pre-wrap;
    overflow-wrap: break-word;
    user-select: none;
  }
  .composer-markdown-overlay.composing { visibility: hidden; }
  .markup-runs { white-space: pre-wrap; overflow-wrap: inherit; }
  span { color: transparent; font: inherit; letter-spacing: inherit; }
  .bold, .italic, .underline, .strike, .quote, .link, .math {
    background: color-mix(in srgb, var(--accent) 10%, transparent);
    text-decoration-line: underline;
    text-decoration-color: color-mix(in srgb, var(--accent) 48%, transparent);
    text-underline-offset: 3px;
    text-decoration-thickness: 1px;
  }
  .code { background: color-mix(in srgb, var(--text) 10%, transparent); }
  .spoiler { background: color-mix(in srgb, var(--text-dim) 20%, transparent); }
  .strike { text-decoration-style: dashed; }
  .quote { text-decoration-style: dotted; }
  @media (forced-colors: active) { .composer-markdown-overlay { display: none; } }
</style>
