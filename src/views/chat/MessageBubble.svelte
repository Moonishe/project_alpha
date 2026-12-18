<script lang="ts">
  import type { Snippet } from "svelte";
  let { out = false, children }: { out?: boolean; children: Snippet } = $props();
</script>
<div class="msg-bubble-col" class:out>{@render children()}</div>

<style>
  .msg-bubble-col {
    /* Keep the tail visible on a narrow pane, even with large text and an avatar.
       The inline keyboard and the message should share the same limits. */
    container: chat-row / inline-size;
    --bubble-limit: min(520px, clamp(74%, 24em, 94%));
    --media-limit: min(440px, clamp(78%, 24em, 94%));
    --channel-limit: min(760px, clamp(86%, 24em, 94%));
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    min-width: 0;
    max-width: 100%;
  }

  .msg-bubble-col.out {
    align-items: flex-end;
  }

</style>
