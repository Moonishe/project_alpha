<script lang="ts" generics="T">
  import { onDestroy, untrack, type Snippet } from "svelte";
  import { overscroll } from "./liquidGlass";
  import { settings as prefs } from "./settings.svelte";
  import { smoothWheel } from "./smoothScroll";
  import { createIdleTimer } from "./idleTimer";

  // Fixed-height rows: only the rows in view (plus a small margin) exist in
  // the DOM, so the list costs the same with 50 items or 50 000.
  let {
    items,
    rowHeight,
    key,
    row,
    onend,
  }: {
    items: T[];
    rowHeight: number;
    key: (item: T) => string | number;
    row: Snippet<[T]>;
    /** Called when the user scrolls near the end of the list. */
    onend?: () => void;
  } = $props();

  const OVERSCAN = 4;
  const LOAD_MORE_MARGIN = 12;

  let viewport = $state<HTMLDivElement>();
  let scrollTop = $state(0);
  let height = $state(0);

  const totalHeight = $derived(items.length * rowHeight);
  const effectiveScrollTop = $derived(
    Math.max(0, Math.min(scrollTop, Math.max(0, totalHeight - height))),
  );
  const first = $derived(
    rowHeight > 0 ? Math.max(0, Math.floor(effectiveScrollTop / rowHeight) - OVERSCAN) : 0,
  );
  const last = $derived(
    rowHeight > 0
      ? Math.min(items.length, Math.ceil((effectiveScrollTop + height) / rowHeight) + OVERSCAN)
      : items.length,
  );
  // An offscreen patch replaces the list but leaves the visible rows intact.
  // Keep just this window so Svelte can skip reconciling its keyed children.
  let previous: T[] = [];
  const visible = $derived.by(() => {
    const rows = items, start = first, end = last;
    if (previous.length === end - start && previous.every((item, i) => item === rows[start + i])) {
      return previous;
    }
    previous = rows.slice(start, end);
    return previous;
  });

  $effect(() => {
    const el = viewport;
    if (!el) return;
    // ResizeObserver runs after layout. Include the dialog dock padding and
    // fill the viewport before paint, even when frame callbacks are throttled.
    const observer = new ResizeObserver(() => {
      height = el.clientHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  });

  // Edge-trigger when crossing into the overscan tail or when new items load
  // (avoids calling onend on every scroll frame near the bottom).
  let wasNearEnd = false;
  let lastEndLen = -1;
  $effect(() => {
    const len = items.length;
    const nearEnd = height > 0 && last >= len - LOAD_MORE_MARGIN;
    if (nearEnd && (!wasNearEnd || len !== lastEndLen)) {
      wasNearEnd = true;
      lastEndLen = len;
      untrack(() => onend?.());
    } else if (!nearEnd) {
      wasNearEnd = false;
    }
  });

  let scrollRaf = 0;
  let isScrolling = $state(false);
  const scrollIdle = createIdleTimer(120, () => { isScrolling = false; });
  function scheduleScroll() {
    isScrolling = true;
    scrollIdle.schedule();
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      if (viewport) scrollTop = viewport.scrollTop;
    });
  }

  onDestroy(() => {
    scrollIdle.cancel();
    if (scrollRaf) cancelAnimationFrame(scrollRaf);
  });
</script>

<div
  class="viewport"
  bind:this={viewport}
  onscroll={scheduleScroll}
  use:smoothWheel={{ enabled: prefs.smoothWheelScroll, speed: prefs.smoothWheelSpeed }}
>
  <div class="spacer" use:overscroll={{ scroller: viewport }} style:height="{totalHeight}px">
    <div class="rows" class:scrolling={isScrolling} style:transform="translateY({first * rowHeight}px)">
      {#each visible as item (key(item))}
        <div class="row" style:height="{rowHeight}px">{@render row(item)}</div>
      {/each}
    </div>
  </div>
</div>

<style>
  .viewport {
    height: 100%;
    overflow-y: auto;
    overflow-x: hidden;
    overflow-anchor: none;
    overscroll-behavior-y: contain;
  }

  .spacer {
    position: relative;
  }

  .rows {
    position: absolute;
    inset: 0 0 auto 0;
  }

  .rows.scrolling {
    will-change: transform;
  }

  .row {
    overflow: hidden;
    contain: layout style;
  }

  .row :global(:focus-visible) {
    outline-offset: -2px;
  }
</style>
