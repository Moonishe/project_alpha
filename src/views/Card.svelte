<script lang="ts">
  import type { Snippet } from "svelte";

  let { title, children }: { title: string; children: Snippet } = $props();
</script>

<section class="wrap">
  <div class="card glass-panel-static">
    <h1>{title}</h1>
    {@render children()}
  </div>
</section>

<style>
  .wrap {
    height: 100%;
    overflow-y: auto;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
    background: var(--chat-bg);
  }

  .card {
    width: 100%;
    max-width: 396px;
    margin: auto 0;
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: 24px;
    border-radius: var(--radius-card, 22px);
  }

  h1 {
    margin: 0;
    font-size: 18px;
    font-weight: 600;
  }
</style>
