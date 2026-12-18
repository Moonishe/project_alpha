<script module lang="ts">
  // Main is keyed by account. Serialize the directory walks even across
  // remounts, without sharing any cache values between account generations.
  let scanning: (() => void) | undefined;
  const waiting = new Set<() => void>();
</script>

<script lang="ts">
  import Icon from "./Icon.svelte";
  import { accountJobIsCurrent, api, effectivePrivacy, formatFileSize, startAccountJob, type AppSettings } from "./ipc";
  import { liquidGlass } from "./liquidGlass";
  import { pluginEngine } from "./plugins/engine.svelte";
  import { settings as prefs } from "./settings.svelte";
  import { subscribeMotionPolicy } from "./liquidGlass/motionPolicy";

  let {
    privacy = null,
    slot = "",
    onopenplugins,
  }: {
    privacy?: AppSettings | null;
    slot?: string;
    onopenplugins?: () => void;
  } = $props();

  let cacheBytes = $state<number | null>(null);

  const eff = $derived(effectivePrivacy(privacy, slot));
  const ghostOn = $derived(
    Boolean(eff && (eff.ghostRead || eff.ghostTyping || eff.ghostOnline)),
  );
  const pluginsOn = $derived(!pluginEngine.safeMode ? pluginEngine.activeCount : 0);
  const hasPills = $derived(
    ghostOn || pluginEngine.safeMode || pluginsOn > 0 || cacheBytes !== null,
  );

  $effect(() => {
    const account = slot;
    cacheBytes = null;
    if (!account || !prefs.showPillStack) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const isPaused = () =>
      document.visibilityState !== "visible" || document.documentElement.dataset.eco === "true";
    function refresh() {
      if (!alive || isPaused() || scanning === refresh) return;
      if (scanning) {
        waiting.add(refresh);
        return;
      }
      const job = startAccountJob(account);
      if (!accountJobIsCurrent(job)) {
        timer = setTimeout(refresh, 30_000);
        return;
      }
      scanning = refresh;
      void api.cacheSize().then((bytes) => {
        if (alive && account === slot && accountJobIsCurrent(job)) cacheBytes = bytes;
      }).catch(() => {}).finally(() => {
        scanning = undefined;
        if (alive && !isPaused()) timer = setTimeout(refresh, 30_000);
        for (const next of waiting) {
          waiting.delete(next);
          next();
          if (scanning) break;
        }
      });
    }
    let paused = true;
    const syncVisibility = () => {
      const next = isPaused();
      if (next === paused) return;
      paused = next;
      clearTimeout(timer);
      if (paused) waiting.delete(refresh);
      else refresh();
    };
    const unsubscribeMotion = subscribeMotionPolicy(syncVisibility);
    syncVisibility();
    return () => {
      alive = false;
      waiting.delete(refresh);
      clearTimeout(timer);
      unsubscribeMotion();
    };
  });
</script>

{#if prefs.showPillStack && hasPills}
  <div class="pill-stack" role="group" aria-label="Статус">
    {#if ghostOn}
      <span class="ps-pill glass-surface accent" use:liquidGlass={{ radius: 14, tier: "capsule" }}>
        <Icon name="ghost" size={12} />
        <span>Призрак</span>
      </span>
    {/if}
    {#if pluginEngine.safeMode}
      <button
        type="button"
        class="ps-pill glass-surface warn"
        use:liquidGlass={{ radius: 14, tier: "capsule" }}
        onclick={() => onopenplugins?.()}
      >
        <Icon name="puzzle" size={12} />
        <span>Safe Mode</span>
      </button>
    {:else if pluginsOn > 0}
      <button
        type="button"
        class="ps-pill glass-surface"
        use:liquidGlass={{ radius: 14, tier: "capsule" }}
        onclick={() => onopenplugins?.()}
      >
        <Icon name="puzzle" size={12} />
        <span>Плагины: {pluginsOn}</span>
      </button>
    {/if}
    {#if cacheBytes !== null}
      <span class="ps-pill glass-surface" use:liquidGlass={{ radius: 14, tier: "capsule" }}>
        <Icon name="cpu" size={12} />
        <span>Кэш: {formatFileSize(cacheBytes)}</span>
      </span>
    {/if}
  </div>
{/if}

<style>
  .pill-stack {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    padding: 4px 10px 6px;
  }

  .ps-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 9px;
    border-radius: var(--radius-pill, 999px);
    border: 1px solid color-mix(in srgb, var(--text) 12%, transparent);
    background: color-mix(in srgb, var(--text) 6%, transparent);
    color: var(--text-dim);
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
  }

  button.ps-pill {
    min-height: 24px;
    cursor: pointer;
    transition:
      background-color calc(var(--dur-ui, 150ms) * var(--anim-speed-scale, 1)) var(--ease-ui, ease),
      border-color calc(var(--dur-ui, 150ms) * var(--anim-speed-scale, 1)) var(--ease-ui, ease),
      color calc(var(--dur-ui, 150ms) * var(--anim-speed-scale, 1)) var(--ease-ui, ease),
      scale calc(var(--dur-press, 110ms) * var(--anim-speed-scale, 1)) var(--ease-ui, ease);
  }

  @media (hover: hover) {
    button.ps-pill:hover:not(:disabled) {
      border-color: color-mix(in srgb, var(--text) 24%, transparent);
      background: color-mix(in srgb, var(--text) 10%, transparent);
    }
  }

  button.ps-pill:active:not(:disabled) {
    scale: var(--press-scale-sm, 0.96);
  }

  :global(:root[data-reduced-motion="true"]) button.ps-pill {
    transition: none;
  }

  @media (prefers-reduced-motion: reduce) {
    button.ps-pill {
      transition: none;
    }
  }

  .ps-pill.accent {
    color: var(--accent);
    background: color-mix(in srgb, var(--accent) 12%, transparent);
    border-color: color-mix(in srgb, var(--accent) 38%, transparent);
  }

  .ps-pill.warn {
    color: var(--warning-fg);
    background: var(--warning-bg);
    border-color: var(--warning-border);
  }
</style>
