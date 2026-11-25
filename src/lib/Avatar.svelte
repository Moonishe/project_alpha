<script lang="ts">
  import { acquireSizedAvatar, avatarUrl } from "./ipc";
  import { settings } from "./settings.svelte";

  let {
    peerId,
    photoId,
    title,
    saved = false,
    size = 42,
    slot = undefined,
  }: {
    peerId: number;
    photoId: string | null;
    title: string;
    /** The chat with oneself gets a bookmark instead of a photo. */
    saved?: boolean;
    size?: number;
    slot?: string;
  } = $props();

  const COLORS = ["#e17076", "#7bc862", "#e5ca77", "#65aadd", "#a695e7", "#ee7aae", "#6ec9cb"];

  let src = $state<string | null>(null);

  // Rows are virtualized, so being mounted means being on screen: the photo
  // is requested only for chats the user actually sees. The sized blob is
  // shared (refcounted) with every other Avatar showing the same photo, so
  // unmounting this one must only release its reference, never revoke the
  // blob while the chat header still displays it.
  $effect(() => {
    src = null;
    if (saved || !photoId || !settings.avatars) return;
    let current = true;
    let release: (() => void) | null = null;
    const dpr = typeof devicePixelRatio === "number" ? devicePixelRatio : 1;
    avatarUrl(peerId, photoId, slot)
      .then((url) => (current ? acquireSizedAvatar(url, size * dpr) : null))
      .then(
        (avatar) => {
          if (!avatar) return;
          if (!current) {
            // The effect died while the shared blob was being resolved: drop the
            // reference immediately, or it would keep the entry alive forever.
            avatar.release();
            return;
          }
          release = avatar.release;
          src = avatar.url;
        },
        () => {},
      );
    return () => {
      current = false;
      release?.();
      release = null;
    };
  });

  const initial = $derived((Array.from(title.trim())[0] ?? "?").toUpperCase());
  const color = $derived(saved ? "#4c9ffe" : COLORS[Math.abs(peerId) % COLORS.length]);
</script>

<span class="avatar" style:width="{size}px" style:height="{size}px" style:background={color}>
  {#if src}
    <img {src} alt="" draggable="false" decoding="async" />
  {:else if saved}
    <svg viewBox="0 0 24 24" width={size * 0.5} height={size * 0.5} aria-hidden="true">
      <path fill="#fff" d="M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1z" />
    </svg>
  {:else}
    <span style:font-size="{size * 0.4}px">{initial}</span>
  {/if}
</span>

<style>
  .avatar {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    overflow: hidden;
    color: #fff;
    font-weight: 600;
  }

  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
</style>
