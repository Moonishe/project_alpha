<script lang="ts">
  import type { Snippet } from "svelte";
  import Logo from "../lib/Logo.svelte";

  let { title, children }: { title: string; children: Snippet } = $props();
</script>

<section class="wrap">
  <div class="card glass-panel-static">
    <header>
      <Logo size={36} />
      <h1>{title}</h1>
    </header>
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

  header {
    display: flex;
    align-items: center;
    gap: 10px;
  }

  h1 {
    margin: 0;
    font-size: calc(18px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }
</style>
