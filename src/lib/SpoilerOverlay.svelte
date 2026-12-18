<script lang="ts">
  import { registerSpoilerCanvas } from "./spoilerTicker";
  import { observeInViewport } from "./viewport.svelte";

  let { active = true, revealed = false }: { active?: boolean; revealed?: boolean } = $props();
  let canvas = $state<HTMLCanvasElement>();

  $effect(() => {
    if (!canvas || !active) return;
    const handle = registerSpoilerCanvas(canvas);
    const stop = observeInViewport(canvas, "0px", (entry) => handle.setVisible(entry.isIntersecting));
    return () => {
      stop();
      handle.dispose();
    };
  });

</script>

<canvas class="spoiler-overlay" class:revealed bind:this={canvas} aria-hidden={active ? "true" : undefined}></canvas>

<style>
  .spoiler-overlay {
    position: absolute;
    inset: 0;
    z-index: 0;
    display: block;
    width: 100%;
    height: 100%;
    pointer-events: none;
    opacity: 0.92;
    transform: scale(1);
    transition: opacity 180ms ease-out, transform 180ms ease-out;
  }

  .spoiler-overlay.revealed {
    opacity: 0;
    transform: scale(1.01);
  }

  @media (prefers-reduced-motion: reduce) {
    .spoiler-overlay {
      transition: none;
    }
  }
</style>
