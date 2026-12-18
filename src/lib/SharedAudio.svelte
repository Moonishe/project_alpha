<script lang="ts">
  import { untrack } from "svelte";
  import Icon from "./Icon.svelte";
  import { acquireMessageFileUrl, formatDuration, type Message } from "./ipc";
  import { allowMessageCacheLoad, messageCacheState } from "./messageMediaCache.svelte";
  import { createAudioPlayer } from "./profilePlayer.svelte";
  import { rangeFill } from "./rangeFill";
  import { pageVisible } from "./viewport.svelte";
  import { sanitizeDisplayLabel } from "./textSanitize";

  let { message, slot, current }: {
    message: Message;
    slot: string;
    current: () => boolean;
  } = $props();

  // message_file uses the persistent cache. Protected and view-once media
  // belong in the chat viewer. Previewing here never marks a voice as read.
  const permitted = $derived(message.playable && !message.ephemeral && !message.deleted &&
    !message.exportProtected && (message.kind === "voice" || message.kind === "audio"));
  const cache = $derived(messageCacheState(slot, message.peerId, message.id));
  const valid = () => permitted && current() && pageVisible() && cache !== "pending";
  const player = $derived.by(() => {
    const account = slot;
    const { id, peerId, duration } = message;
    const live = () => valid() && slot === account && message.peerId === peerId && message.id === id;
    return createAudioPlayer({ id, duration }, live, (_, progress) =>
      acquireMessageFileUrl(peerId, id, progress, account));
  });
  $effect(() => {
    const owner = player;
    return owner.stop;
  });
  $effect(() => {
    if (!valid() || cache === "evicted") untrack(player.stop);
  });

  function toggle() {
    if (!valid() || !allowMessageCacheLoad(slot, message.peerId, message.id)) return;
    void player.toggle(player.track);
  }

  const name = $derived(message.kind === "voice" ? "голосовое сообщение" :
    sanitizeDisplayLabel(message.fileName || "") || "аудиозапись");
  const pending = $derived(player.status === "pending");
  const failed = $derived(player.status === "failed");
  const playing = $derived(player.status === "playing");
  const started = $derived(playing || player.status === "paused" || player.position > 0);
  const percent = $derived(pending && message.fileSize > 0 && player.bytes > 0
    ? Math.min(100, Math.floor(100 * player.bytes / message.fileSize)) : null);
  const action = $derived(pending ? "Отменить загрузку" : failed ? "Повторить" : playing ? "Пауза" :
    started ? "Продолжить" : "Слушать");
  const time = $derived(formatDuration(player.position) + " из " + formatDuration(player.duration));
</script>

{#if permitted}
  <div class="shared-audio" class:failed>
    <button type="button" onclick={toggle} disabled={cache === "pending"} title={action}
      aria-label={action + " «" + name + "»"}>
      <Icon name={pending ? "loading-ring" : failed ? "refresh" : playing ? "pause" : "play"}
        size={16} tone="solid" filled />
    </button>
    {#if failed}
      <span class="error" role="status">Ошибка</span>
    {:else if started && player.duration > 0}
      <input type="range" class="os-range" min="0" step="0.1" max={player.duration}
        aria-label={"Перемотать «" + name + "»"} aria-valuetext={time} value={player.position}
        use:rangeFill={[player.position, player.duration]} oninput={(e) => player.seek(e.currentTarget.valueAsNumber)} />
    {:else}
      <span class="track" aria-hidden="true"><span style:width={(percent ?? 0) + "%"}></span></span>
    {/if}
    {#if !failed}
      <span class="time" title={time}>{percent !== null ? percent + "%" :
        started ? formatDuration(player.position) : player.duration > 0 ? formatDuration(player.duration) : "–:––"}</span>
    {/if}
  </div>
{/if}

<style>
  .shared-audio {
    display: grid;
    grid-template-columns: 30px minmax(0, 1fr) auto;
    align-items: center;
    gap: 7px;
    min-width: 0;
    min-height: 34px;
    font-size: var(--fs-xs);
    color: var(--text-dim);
  }
  button {
    display: grid;
    place-items: center;
    width: 30px;
    height: 30px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: color-mix(in srgb, var(--accent) 15%, transparent);
    color: var(--accent);
    cursor: pointer;
  }
  button:enabled:is(:hover, :focus-visible) {
    background: color-mix(in srgb, var(--accent) 24%, transparent);
  }
  .failed button, .error { color: var(--danger); }
  .error { grid-column: 2 / -1; }
  .time { font-variant-numeric: tabular-nums; white-space: nowrap; }
  .track, .track > span {
    display: block;
    height: 4px;
    border-radius: 99px;
    background: color-mix(in srgb, var(--text) 18%, transparent);
  }
  .track > span { background: var(--accent); }
  .shared-audio .os-range { --range-thumb: 12px; height: 30px; }
  .shared-audio .os-range::-webkit-slider-runnable-track { height: 4px; }
  .shared-audio .os-range::-webkit-slider-thumb { height: 12px; margin-top: -4px; }
</style>
