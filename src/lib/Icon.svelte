<script module lang="ts">
  export type IconName =
    | "open"
    | "pin"
    | "unpin"
    | "read"
    | "unread"
    | "archive"
    | "unarchive"
    | "info"
    | "clear"
    | "delete"
    | "leave"
    | "reply"
    | "copy"
    | "link"
    | "save"
    | "folder"
    | "edit"
    | "forward"
    | "mute"
    | "unmute"
    | "select"
    | "cut"
    | "paste"
    | "selectAll"
    | "bold"
    | "italic"
    | "underline"
    | "strike"
    | "code"
    | "spoiler"
    | "quote"
    | "close"
    | "chevron-right"
    | "chevron-left"
    | "chevron-up"
    | "chevron-down"
    | "image"
    | "video"
    | "expand"
    | "flip"
    | "rotate"
    | "search"
    | "trash-chat"
    | "sparkle"
    | "check-circle"
    | "alert-triangle"
    | "info-circle"
    | "command"
    | "bookmark"
    | "settings"
    | "play"
    | "pause"
    | "music"
    | "sun"
    | "moon"
    | "plus"
    | "minus"
    | "user"
    | "users"
    | "cpu"
    | "chat"
    | "send"
    | "arrow-down"
    | "calendar"
    | "volume"
    | "menu"
    | "mic"
    | "attach"
    | "smile"
    | "shield"
    | "wrench"
    | "layout"
    | "eye"
    | "heart"
    | "phone"
    | "gift"
    | "clock"
    | "file"
    | "broadcast"
    | "at"
    | "back"
    | "pip"
    | "ghost";

  export type IconTone = "auto" | "accent" | "muted" | "danger" | "solid";

  export const ICON_PATHS: Record<IconName, string> = {
    open: "M5 12h14M13 6l6 6-6 6",
    pin: "M9 4h6l-1 6 3 3v2H7v-2l3-3-1-6zM12 15v5",
    unpin: "M9 4h6l-1 6 3 3v2H7v-2l3-3-1-6zM12 15v5M4 4l16 16",
    read: "M3 12.5l4 4 7-9M11 15l2 2 8-10",
    unread: "M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10z",
    archive: "M4 5h16v4H4zM5 9v10h14V9M10 13h4",
    unarchive: "M4 5h16v4H4zM5 9v10h14V9M12 17v-5M9.5 14.5 12 12l2.5 2.5",
    info: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11v6M12 7.5v.5",
    clear: "M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13M10 11v6M14 11v6",
    delete: "M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13",
    leave: "M10 4H5v16h5M14 8l4 4-4 4M18 12H9",
    reply: "M10 7 4 12l6 5v-3c5 0 8 1 10 5 0-6-3-10-10-10V7z",
    copy: "M8 8h11v12H8zM5 16V4h11",
    link: "M10 14a4 4 0 0 0 5.6 0l3-3a4 4 0 0 0-5.6-5.6l-1 1M14 10a4 4 0 0 0-5.6 0l-3 3a4 4 0 0 0 5.6 5.6l1-1",
    save: "M12 4v11m-5-5 5 5 5-5M5 20h14",
    folder: "M4 7a1 1 0 0 1 1-1h4l2 2h8a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z",
    edit: "M4 20h4L19 9l-4-4L4 16v4zM13 7l4 4",
    forward: "M14 7l6 5-6 5v-3c-5 0-8 1-10 5 0-6 3-10 10-10V7z",
    mute: "M11 5 6 9H3v6h3l5 4V5zM16 9l5 6M21 9l-5 6",
    unmute: "M11 5 6 9H3v6h3l5 4V5zM15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13",
    select: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM8 12l3 3 5-6",
    cut: "M6 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM6 14a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM8 9l11 9M8 15L19 6",
    paste: "M9 4h6v3H9zM7 6H5v14h14V6h-2",
    selectAll: "M4 7V4h3M17 4h3v3M4 17v3h3M17 20h3v-3M8 9h8M8 12h8M8 15h5",
    bold: "M7 5h6a3.5 3.5 0 0 1 0 7H7V5zM7 12h7a3.5 3.5 0 0 1 0 7H7v-7z",
    italic: "M10 5h7M7 19h7M13.5 5l-3 14",
    underline: "M7 5v6a5 5 0 0 0 10 0V5M5 19h14",
    strike: "M5 12h14M16 7.5c0-1.9-1.8-3-4-3s-4 1.1-4 3c0 1.4 1 2.2 2.5 2.7M8 16.5c0 1.9 1.8 3 4 3s4-1.1 4-3",
    code: "M9 8l-4 4 4 4M15 8l4 4-4 4M13 6l-2 12",
    spoiler: "M3 12s3.5-6 9-6 9 6 9 6-3.5 6-9 6-9-6-9-6zM4 4l16 16",
    quote: "M5 7h14M5 12h14M5 17h10",
    close: "M6 6l12 12M18 6L6 18",
    "chevron-right": "M9 6l6 6-6 6",
    "chevron-left": "M15 6l-6 6 6 6",
    "chevron-up": "M6 15l6-6 6 6",
    "chevron-down": "M6 9l6 6 6-6",
    image: "M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zM8.5 9.5a1.5 1.5 0 1 0 0 .01M20 15l-4.5-4.5L7 19",
    video: "M3 7a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM16 10l5-3v10l-5-3z",
    expand: "M15 4h5v5M9 20H4v-5M20 4l-6 6M4 20l6-6",
    flip: "M8 7l-4 4 4 4M4 11h16M16 13l4-4-4-4M12 4v16",
    rotate: "M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6",
    search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-3.8-3.8",
    "trash-chat": "M20 14a2 2 0 0 1-2 2H8l-4 4V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2zM9 9h6M10 9v5h4V9",
    sparkle: "M12 3l2.2 6.2L20.5 11l-6.3 1.8L12 19l-2.2-6.2L3.5 11l6.3-1.8z",
    "check-circle": "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM8.5 12.2l2.3 2.3 4.7-5",
    "alert-triangle": "M12 4L3.2 19h17.6zM12 10v4M12 16.5v.5",
    "info-circle": "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11v6M12 7.5v.5",
    command: "M7 9a2 2 0 1 1 2-2v10a2 2 0 1 1-2-2h10a2 2 0 1 1-2 2V7a2 2 0 1 1 2 2z",
    bookmark: "M6 4h12v16l-6-4-6 4z",
    settings: "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z",
    play: "M8 5v14l11-7z",
    pause: "M7 5h3.5v14H7zM13.5 5H17v14h-3.5z",
    music: "M9 18V6l11-2v12M9 18a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0zM20 16a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0z",
    sun: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4",
    moon: "M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z",
    plus: "M12 5v14M5 12h14",
    minus: "M5 12h14",
    user: "M12 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM5 20a7 7 0 0 1 14 0",
    users: "M9 4.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7zM3 19a6 6 0 0 1 12 0M17 10a3 3 0 1 0 0-6M21 19a5 5 0 0 0-4-4.9",
    cpu: "M5 7h14a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2zM7 4v3M12 4v3M17 4v3M7 17v3M12 17v3M17 17v3M8 10h2v4H8zM14 10h2v4h-2z",
    chat: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z",
    send: "M22 2L11 13M22 2l-7 20-4-9-9-4z",
    "arrow-down": "M12 5v14M6 13l6 6 6-6",
    calendar: "M4 6h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1zM8 3v3M16 3v3M3 10h18",
    volume: "M11 5L6 9H3v6h3l5 4V5zM15.5 8.5a5 5 0 0 1 0 7",
    menu: "M4 7h16M4 12h16M4 17h16",
    mic: "M12 3a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3zM5 12a7 7 0 0 0 14 0M12 19v3M9 22h6",
    attach: "M20.5 11.5l-8.1 8.1a5.2 5.2 0 0 1-7.4-7.4l8.4-8.4a3.5 3.5 0 0 1 4.9 4.9l-8.4 8.4a1.7 1.7 0 0 1-2.4-2.4l7.7-7.7",
    smile: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM8.5 14.5a4.5 4.5 0 0 0 7 0M9 9.5v.5M15 9.5v.5",
    shield: "M12 3l7 3v6c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V6l7-3z",
    wrench: "M14.7 6.3a4 4 0 0 0-5.4 5.4L4 17l3 3 5.3-5.3a4 4 0 0 0 5.4-5.4l-2.2 2.2-2.2-2.2 2.2-2.2z",
    layout: "M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM9 5v14",
    eye: "M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z",
    heart: "M12 20.5s-7.5-4.6-9.4-9.1C1.1 7.8 3.6 4.5 7.2 4.5c2 0 3.7 1 4.8 2.6 1.1-1.6 2.8-2.6 4.8-2.6 3.6 0 6.1 3.3 4.6 6.9-1.9 4.5-9.4 9.1-9.4 9.1z",
    phone: "M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z",
    gift: "M20 12v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-8M2 7h20v5H2zM12 22V7M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7zM12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7z",
    clock: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2",
    file: "M6 3h8l5 5v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM14 3v5h5",
    broadcast: "M12 10.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM8.5 15.5a5 5 0 0 1 0-7M15.5 8.5a5 5 0 0 1 0 7M5.5 18.5a9.5 9.5 0 0 1 0-13M18.5 5.5a9.5 9.5 0 0 1 0 13",
    at: "M16 12a4 4 0 1 0-8 0 4 4 0 0 0 8 0zm0 0v1.5a2.5 2.5 0 0 0 5 0V12a9 9 0 1 0-3.6 7.2",
    back: "M19 12H5M12 19l-7-7 7-7",
    pip: "M3 6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM13 12h6v4h-6z",
    ghost: "M12 3a7 7 0 0 0-7 7v9.5c0 .4.5.6.8.3L8 18l2 1.8c.4.3 1 .3 1.4 0L12 19l.6.8c.4.3 1 .3 1.4 0L16 18l2.2 1.8c.3.3.8.1.8-.3V10a7 7 0 0 0-7-7zM9.5 10.5h.01M14.5 10.5h.01",
  };
</script>

<script lang="ts">
  import { settings } from "./settings.svelte";
  import { packIconUrl, type IconPack } from "./iconPacks";

  let {
    name,
    size = 18,
    strokeWidth = 1.75,
    filled = false,
    tone = "auto",
    pack,
    class: className = "",
  }: {
    name: IconName;
    size?: number;
    strokeWidth?: number;
    filled?: boolean;
    tone?: IconTone;
    pack?: IconPack;
    class?: string;
  } = $props();

  const activePack = $derived(pack ?? settings.iconPack);
  const d = $derived(ICON_PATHS[name]);
  const customUrl = $derived(packIconUrl(activePack, name));
</script>

{#if customUrl}
  <span
    class="ox-icon ox-icon-pack ox-tone-{tone} {className}"
    data-icon-pack={activePack}
    style:--ox-icon-url="url('{customUrl}')"
    style:width="{size}px"
    style:height="{size}px"
    aria-hidden="true"
  ></span>
{:else}
  <svg
    class="ox-icon ox-icon-svg ox-tone-{tone} {className}"
    viewBox="0 0 24 24"
    width={size}
    height={size}
    fill={filled ? "color-mix(in srgb, currentColor 20%, transparent)" : "none"}
    stroke="currentColor"
    stroke-width={strokeWidth}
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path {d} />
  </svg>
{/if}

<style>
  .ox-icon {
    display: block;
    flex: none;
    pointer-events: none;
    transition: color 140ms ease, background-color 140ms ease, filter 160ms ease, opacity 140ms ease;
  }

  :where(.ox-icon-pack) {
    display: block;
    background-color: currentColor;
    background-image: var(--ox-pack-gradient, var(--icon-glass-gradient));
    -webkit-mask-image: var(--ox-icon-url);
    mask-image: var(--ox-icon-url);
    -webkit-mask-size: contain;
    mask-size: contain;
    -webkit-mask-repeat: no-repeat;
    mask-repeat: no-repeat;
    -webkit-mask-position: center;
    mask-position: center;
  }

  .ox-icon-pack[data-icon-pack="upixel"],
  :global(:root[data-icon-pack="upixel"]) .ox-icon-pack {
    image-rendering: pixelated;
    filter: var(--icon-pixel-shadow, none);
  }

  :global(:where(:root[data-icon-tint="accent"])) :where(.ox-icon-svg.ox-tone-auto) {
    color: color-mix(in srgb, currentColor 72%, var(--accent) 28%);
  }

  :global(:where(:root[data-icon-tint="accent"])) :where(.ox-icon-pack.ox-tone-auto) {
    --ox-pack-gradient: var(--icon-accent-auto-gradient);
  }

  .ox-icon.ox-tone-accent {
    color: var(--accent);
  }

  .ox-icon-pack.ox-tone-accent {
    --ox-pack-gradient: var(--icon-accent-gradient);
  }

  .ox-icon.ox-tone-muted {
    color: var(--text-dim);
    opacity: 0.88;
  }

  .ox-icon.ox-tone-danger {
    color: var(--danger);
  }

  .ox-icon-pack.ox-tone-muted,
  .ox-icon-pack.ox-tone-danger {
    --ox-pack-gradient: none;
    background-image: none;
  }

  .ox-icon.ox-tone-solid,
  .ox-icon-pack.ox-tone-solid,
  :global(:root[data-icon-tint="accent"]) .ox-icon.ox-tone-solid,
  :global(:root[data-icon-tint="accent"]) .ox-icon-pack.ox-tone-solid,
  :global(:root[data-icon-pack="upixel"]) .ox-icon-pack.ox-tone-solid {
    color: inherit;
    background-image: none;
    --ox-pack-gradient: none;
    filter: none;
  }

  :global(:where(:root[data-icon-tint="mono"])) :where(.ox-icon-pack.ox-tone-auto),
  :global(:root[data-icon-tint="mono"]) .ox-icon-pack.ox-tone-accent,
  :global(:root[data-icon-tint="mono"]) .ox-icon-pack.ox-tone-muted,
  :global(:root[data-icon-tint="mono"]) .ox-icon-pack.ox-tone-danger,
  :global(:root[data-icon-tint="mono"]) .ox-icon-pack.ox-tone-solid {
    background-image: none;
    --ox-pack-gradient: none;
    filter: none;
  }

  :global(:root[data-icon-tint="mono"]) .ox-icon-svg.ox-tone-accent {
    filter: none;
  }

  :global([data-eco="true"]) .ox-icon,
  :global([data-hq="false"]) .ox-icon {
    filter: none !important;
  }

  @media (prefers-reduced-motion: reduce) {
    .ox-icon {
      filter: none !important;
      transition: none;
    }
  }
</style>
