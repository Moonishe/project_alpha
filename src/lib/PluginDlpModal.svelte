<script lang="ts">
  import { onMount } from "svelte";
  import Icon from "./Icon.svelte";
  import { squish } from "./liquidGlass";
  import { trapFocusInContainer } from "./overlay";
  import type { PluginDlpDecision, PluginDlpPrompt } from "./plugins/dlp";
  import { screenMask } from "./streamer";
  const mask = screenMask();
  const masked = $derived(mask.enabled());

  let {
    prompt,
    onresolve,
  }: {
    prompt: PluginDlpPrompt;
    onresolve: (decision: PluginDlpDecision) => void;
  } = $props();

  let box = $state<HTMLDivElement>();
  let denyBtn = $state<HTMLButtonElement>();
  let invoker: HTMLElement | null = null;

  const ACTION_LABELS: Record<PluginDlpPrompt["action"], string> = {
    sendMessage: "отправку сообщения",
    insertDraft: "подстановку текста в поле ввода",
    copyToClipboard: "копирование в буфер обмена",
  };

  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!document.querySelector(".lock-overlay, .security-curtain, .hidden-pin-backdrop")) {
      (denyBtn ?? box)?.focus();
    }
    return () => {
      if (
        invoker?.isConnected &&
        !document.querySelector(".lock-overlay, .security-curtain, .hidden-pin-backdrop")
      ) {
        invoker.focus();
      }
    };
  });

  function onkeydown(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229 || event.repeat || event.defaultPrevented) return;
    if (document.querySelector(".lock-overlay, .security-curtain")) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      onresolve("deny");
    } else if (event.key === "Tab") {
      trapFocusInContainer(event, box);
    }
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="dlp-overlay">
  <button
    type="button"
    class="dlp-backdrop"
    aria-hidden="true"
    tabindex="-1"
    onclick={() => onresolve("deny")}
  ></button>
  <div
    class="dlp-box glass-panel-static"
    role="alertdialog"
    aria-modal="true"
    aria-labelledby="dlp-modal-title"
    aria-describedby="dlp-modal-desc"
    tabindex="-1"
    bind:this={box}
  >
    <header class="dlp-head">
      <Icon name="shield" size={20} />
      <h2 id="dlp-modal-title">Защита от утечки данных</h2>
    </header>
    <p id="dlp-modal-desc" class="dlp-desc">
      Плагин <strong>{prompt.pluginName}</strong> (<code>@{prompt.pluginId}</code>) пытается
      выполнить {ACTION_LABELS[prompt.action]} с чувствительными данными:
    </p>
    <ul class="dlp-list">
      {#each prompt.findings as finding, index (`${finding.kind}:${index}`)}
        <li>
          <span class="dlp-label">{finding.label}</span>
          <code class="dlp-preview">{masked ? "Скрыто в режиме стримера" : finding.preview}</code>
        </li>
      {/each}
    </ul>
    <div class="dlp-actions">
      <button
        type="button"
        class="dlp-btn danger"
        use:squish={{ scale: 0.95 }}
        onclick={() => onresolve("disable")}
      >Отключить плагин</button>
      <button
        type="button"
        class="dlp-btn ghost"
        use:squish={{ scale: 0.95 }}
        disabled={masked}
        onclick={() => !masked && onresolve("once")}
      >Один раз</button>
      <button
        type="button"
        class="dlp-btn primary"
        bind:this={denyBtn}
        use:squish={{ scale: 0.95 }}
        onclick={() => onresolve("deny")}
      >Запретить</button>
    </div>
  </div>
</div>

<style>
  .dlp-overlay {
    position: fixed;
    inset: 0;
    z-index: var(--z-dlp, 85);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
  }

  .dlp-backdrop {
    position: absolute;
    inset: 0;
    border: none;
    background: var(--scrim);
    -webkit-backdrop-filter: blur(4px);
    backdrop-filter: blur(4px);
    animation: dlp-fade-in calc(var(--dur-modal, 220ms) * var(--anim-speed-scale, 1)) var(--ease-ui, ease) both;
  }

  :global(:root[data-eco="true"]) .dlp-backdrop,
  :global(:root[data-hq="false"]) .dlp-backdrop {
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
  }

  .dlp-box {
    position: relative;
    z-index: 1;
    isolation: isolate;
    box-sizing: border-box;
    width: min(440px, 100%);
    max-height: calc(100dvh - 32px);
    overflow: auto;
    overscroll-behavior: contain;
    padding: 18px 20px;
    border-radius: var(--radius-sheet, 20px);
    display: flex;
    flex-direction: column;
    gap: 12px;
    outline: none;
    animation: dlp-box-in calc(var(--dur-modal, 220ms) * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  @keyframes dlp-fade-in {
    from { opacity: 0; }
    to { opacity: 1; }
  }

  @keyframes dlp-box-in {
    from {
      opacity: 0;
      transform: translate3d(0, 10px, 0) scale(0.96);
    }
    to {
      opacity: 1;
      transform: translate3d(0, 0, 0) scale(1);
    }
  }

  :global(:root[data-reduced-motion="true"]) .dlp-backdrop,
  :global(:root[data-reduced-motion="true"]) .dlp-box {
    animation: none !important;
  }

  @media (prefers-reduced-motion: reduce) {
    .dlp-backdrop,
    .dlp-box {
      animation: none !important;
    }
  }

  .dlp-head {
    display: flex;
    align-items: center;
    gap: 10px;
    color: var(--danger);
  }

  .dlp-head h2 {
    margin: 0;
    font-size: calc(16px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text);
  }

  .dlp-desc {
    margin: 0;
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    line-height: 1.45;
    overflow-wrap: anywhere;
  }

  .dlp-list {
    margin: 0;
    padding: 8px 12px;
    list-style: none;
    min-height: 0;
    max-height: 40dvh;
    overflow-y: auto;
    overscroll-behavior: contain;
    border-radius: 12px;
    background: color-mix(in srgb, var(--danger) 10%, var(--bg-input));
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .dlp-list li {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .dlp-label {
    font-weight: 500;
    color: var(--text);
  }

  .dlp-preview {
    min-width: 0;
    overflow-wrap: anywhere;
    text-align: right;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }

  .dlp-actions {
    flex: none;
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 4px;
  }

  .dlp-btn {
    padding: 8px 14px;
    border-radius: 10px;
    border: 1px solid transparent;
    font: inherit;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
  }

  .dlp-btn.primary {
    background: var(--accent);
    color: var(--accent-text);
  }

  .dlp-btn.ghost {
    background: var(--bg-input);
    color: var(--text);
    border-color: var(--contour-edge);
  }

  .dlp-btn.danger {
    background: color-mix(in srgb, var(--danger) 18%, transparent);
    color: var(--danger);
    border-color: color-mix(in srgb, var(--danger) 35%, transparent);
  }
</style>
