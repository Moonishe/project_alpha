<script lang="ts">
  import type { FolderRefreshStatus } from "./folderOrder";

  let { status, onretry }: { status: FolderRefreshStatus; onretry: () => void } = $props();
</script>

{#if status !== "idle"}
  <div class="folder-refresh-notice">
    {#if status === "failed"}
      <p role="alert">Изменения папок сохранены, но не удалось обновить список.</p>
      <button type="button" onclick={onretry}>Обновить список папок</button>
    {:else}
      <p role="status">Изменения папок сохранены. Обновляем список…</p>
    {/if}
  </div>
{/if}

<style>
  .folder-refresh-notice {
    flex: none;
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 6px 12px;
    margin: 8px 12px;
    padding: 8px 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius-control, 12px);
    background: var(--bg-raised);
    color: var(--text);
    font-size: calc(13px * var(--text-scale, 1));
  }
  p {
    margin: 0;
    overflow-wrap: anywhere;
  }
  button {
    max-width: 100%;
    padding: 6px 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-control, 12px);
    background: var(--bg-hover);
    color: var(--text);
    cursor: pointer;
    white-space: normal;
    overflow-wrap: anywhere;
  }
  button:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
</style>
