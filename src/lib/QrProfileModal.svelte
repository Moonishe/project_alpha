<script lang="ts">
  import { onMount } from "svelte";
  import { api } from "./ipc";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";
  import { squish } from "./liquidGlass/spring";
  import Icon from "./Icon.svelte";

  type QrTheme = {
    id: "dark" | "light" | "accent" | "mono";
    label: string;
    dark: string;
    light: string;
    cardBg: string;
    labelColor: string;
  };

  const THEMES: QrTheme[] = [
    { id: "dark", label: "Тёмная", dark: "#e2ecff", light: "#111827", cardBg: "linear-gradient(145deg, #111827, #1e293b)", labelColor: "#e2ecff" },
    { id: "light", label: "Светлая", dark: "#0f172a", light: "#ffffff", cardBg: "linear-gradient(145deg, #ffffff, #eef4ff)", labelColor: "#0f172a" },
    { id: "accent", label: "Стекло", dark: "#0b2545", light: "#eaf4ff", cardBg: "linear-gradient(145deg, #3b82f6, #06b6d4)", labelColor: "#061933" },
    { id: "mono", label: "Моно", dark: "#111111", light: "#f4f4f5", cardBg: "linear-gradient(145deg, #27272a, #18181b)", labelColor: "#f4f4f5" },
  ];

  let {
    username,
    displayTitle = "",
    onclose,
  }: {
    username: string;
    displayTitle?: string;
    onclose: () => void;
  } = $props();

  let box = $state<HTMLElement>();
  let themeId = $state<QrTheme["id"]>("dark");
  let svgText = $state("");
  let loading = $state(true);
  let error = $state("");
  let copied = $state(false);
  let copiedTimer: ReturnType<typeof setTimeout> | null = null;
  let seq = 0;

  const cleanUser = $derived(username.trim().replace(/^@+/, ""));
  const profileUrl = $derived(`https://t.me/${cleanUser}`);
  const activeTheme = $derived(THEMES.find((t) => t.id === themeId) ?? THEMES[0]);
  const svgDataUrl = $derived(
    svgText ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgText)}` : "",
  );

  $effect(() => {
    const u = cleanUser;
    const th = activeTheme;
    const cur = ++seq;
    loading = true;
    error = "";
    svgText = "";
    api
      .renderUsernameQr(u, th.dark, th.light)
      .then((svg) => {
        if (cur !== seq) return;
        svgText = svg;
      })
      .catch((err) => {
        if (cur !== seq) return;
        error = err instanceof Error ? err.message : String(err);
      })
      .finally(() => {
        if (cur === seq) loading = false;
      });
  });

  onMount(() => {
    const invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    box?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector(".lock-overlay, .security-curtain")) return;
      if (overlayAboveDrawerOpen(box)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onclose();
        return;
      }
      if (e.key === "Tab") {
        trapFocusInContainer(e, box);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      if (copiedTimer) clearTimeout(copiedTimer);
      if (invoker?.isConnected) invoker.focus();
    };
  });

  let qrAlive = true;
  $effect(() => {
    qrAlive = true;
    return () => {
      qrAlive = false;
    };
  });

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(profileUrl);
      if (!qrAlive) return;
      copied = true;
      if (copiedTimer) clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => {
        if (!qrAlive) return;
        copied = false;
        copiedTimer = null;
      }, 1500);
    } catch {
      /* clipboard denied */
    }
  }

  function downloadSvg() {
    if (!svgText) return;
    const blob = new Blob([svgText], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${cleanUser || "profile"}-qr-${activeTheme.id}.svg`;
    a.style.display = "none";
    document.body.appendChild(a);
    try {
      a.click();
    } finally {
      a.remove();
    }
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
</script>

<div class="qrp-backdrop" role="presentation" onclick={(e) => { if (e.target === e.currentTarget) onclose(); }}>
  <div
    class="qr-profile-modal glass-panel-static"
    bind:this={box}
    role="dialog"
    aria-modal="true"
    aria-labelledby="qrp-title"
    tabindex="-1"
  >
    <header class="qrp-head">
      <h2 id="qrp-title">QR-код профиля</h2>
      <button type="button" class="sheet-close-btn" aria-label="Закрыть" onclick={onclose} use:squish>
        <Icon name="close" size={16} />
      </button>
    </header>

    <div class="qrp-body">
      <div class="qrp-card" style:background={activeTheme.cardBg}>
        <div class="qrp-frame" style:background={activeTheme.light} style:color={activeTheme.dark}>
          {#if loading}
            <Icon name="loading-ring" size={26} />
          {:else if error}
            <span class="qrp-err">{error}</span>
          {:else if svgDataUrl}
            <img src={svgDataUrl} alt={`QR-код для @${cleanUser}`} width="220" height="220" draggable="false" />
          {/if}
        </div>
        {#if displayTitle}
          <div class="qrp-name" style:color={activeTheme.labelColor}>{displayTitle}</div>
        {/if}
        <div class="qrp-handle" style:color={activeTheme.labelColor}>@{cleanUser}</div>
      </div>

      <div
        class="qrp-themes"
        role="radiogroup"
        aria-label="Тема QR-кода"
        tabindex="-1"
        onkeydown={(e) => {
          if (e.ctrlKey || e.metaKey || e.altKey) return;
          const nextKey = e.key === "ArrowRight" || e.key === "ArrowDown";
          const prevKey = e.key === "ArrowLeft" || e.key === "ArrowUp";
          if (!nextKey && !prevKey) return;
          e.preventDefault();
          const cur = THEMES.findIndex((t) => t.id === themeId);
          const delta = nextKey ? 1 : -1;
          const nextIdx = (cur + delta + THEMES.length) % THEMES.length;
          themeId = THEMES[nextIdx].id;
          const buttons = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]');
          buttons[nextIdx]?.focus();
        }}
      >
        {#each THEMES as theme (theme.id)}
          <button
            type="button"
            class="qrp-chip"
            class:active={theme.id === themeId}
            role="radio"
            aria-checked={theme.id === themeId}
            tabindex={theme.id === themeId ? 0 : -1}
            onclick={() => (themeId = theme.id)}
            use:squish
          >
            <span class="qrp-dot" style:background={theme.dark} style:border-color={theme.light}></span>
            {theme.label}
          </button>
        {/each}
      </div>

      <div class="qrp-actions">
        <button type="button" class="qrp-btn" onclick={copyLink} use:squish>
          <Icon name={copied ? "check-circle" : "copy"} size={15} />
          {copied ? "Скопировано" : "Копировать ссылку"}
        </button>
        <button type="button" class="qrp-btn qrp-btn-primary" disabled={!svgText} onclick={downloadSvg} use:squish>
          <Icon name="download" size={15} />
          Сохранить SVG
        </button>
      </div>
    </div>
  </div>
</div>

<style>
  .qrp-backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-viewer);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
    background: var(--scrim);
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
    overscroll-behavior: contain;
    animation: qrp-fade calc(170ms * var(--anim-speed-scale, 1)) ease-out;
  }

  .qr-profile-modal {
    width: min(360px, 92vw);
    max-height: calc(100dvh - 32px);
    overflow: hidden;
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: 16px;
    border-radius: var(--radius-sheet, 20px);
    color: var(--text);
    outline: none;
    animation: qrp-pop calc(220ms * var(--anim-speed-scale, 1)) cubic-bezier(0.22, 1, 0.36, 1);
  }

  .qrp-head {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  .qrp-body {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .qrp-head h2 {
    margin: 0;
    font-size: calc(15.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .qrp-card {
    border-radius: 18px;
    padding: 20px 18px 16px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
    border: 1px solid var(--hairline);
  }

  .qrp-frame {
    width: min(236px, 100%);
    height: auto;
    aspect-ratio: 1;
    box-sizing: border-box;
    border-radius: 16px;
    padding: 8px;
    display: flex;
    align-items: center;
    justify-content: center;
    box-shadow: 0 10px 28px rgba(0, 0, 0, 0.18);
  }

  .qrp-frame img {
    display: block;
    width: 100%;
    height: auto;
    aspect-ratio: 1;
    border-radius: 8px;
  }

  .qrp-err {
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    color: var(--danger);
    text-align: center;
    padding: 8px;
  }

  .qrp-name {
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    text-align: center;
  }

  .qrp-handle {
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    opacity: 0.85;
    font-weight: 500;
  }

  .qrp-themes {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(74px, 1fr));
    gap: 6px;
  }

  .qrp-chip {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    padding: 7px 6px;
    border-radius: var(--radius-control, 10px);
    border: 1px solid var(--hairline);
    background: var(--bg-hover);
    color: var(--text);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
  }

  .qrp-chip.active {
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 18%, transparent);
    font-weight: 600;
  }

  .qrp-dot {
    width: 10px;
    height: 10px;
    border-radius: 999px;
    border: 1.5px solid;
    flex: none;
  }

  .qrp-actions {
    display: flex;
    gap: 8px;
  }

  .qrp-btn {
    flex: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 9px 10px;
    border-radius: var(--radius-control, 10px);
    border: 1px solid var(--hairline);
    background: var(--bg-hover);
    color: var(--text);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
  }

  .qrp-btn:disabled {
    opacity: 0.5;
    cursor: default;
  }

  .qrp-btn-primary {
    border-color: transparent;
    background: var(--accent);
    color: var(--accent-text);
    font-weight: 600;
  }

  @keyframes qrp-fade {
    from { opacity: 0; }
    to { opacity: 1; }
  }

  @keyframes qrp-pop {
    from { opacity: 0; transform: scale(0.95) translate3d(0, 10px, 0); }
    to { opacity: 1; transform: scale(1) translate3d(0, 0, 0); }
  }

  :global(:root[data-reduced-motion="true"]) .qrp-backdrop,
  :global(:root[data-reduced-motion="true"]) .qr-profile-modal,
  :global(:root[data-eco="true"]) .qrp-backdrop,
  :global(:root[data-eco="true"]) .qr-profile-modal {
    animation: none;
  }

  :global(:root[data-eco="true"]) .qrp-backdrop,
  :global(:root[data-hq="false"]) .qrp-backdrop {
    backdrop-filter: none;
  }

  @media (prefers-reduced-transparency: reduce) {
    .qrp-backdrop { backdrop-filter: none; }
  }

  @media (prefers-reduced-motion: reduce) {
    .qrp-backdrop, .qr-profile-modal { animation: none; }
  }
</style>
