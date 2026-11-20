<script lang="ts">
  import { onMount } from "svelte";

  /**
   * A small emoji panel. The glyphs come from the system emoji font, so
   * there are no image assets to load or keep in memory.
   */
  let { onpick, onclose }: { onpick: (emoji: string) => void; onclose: () => void } = $props();

  const RECENT_KEY = "oxigram.recentEmoji";
  const RECENT_MAX = 24;

  const GROUPS: { title: string; list: string }[] = [
    {
      title: "Смайлы",
      list: "😀 😃 😄 😁 😆 😅 😂 🤣 😊 😇 🙂 🙃 😉 😌 😍 🥰 😘 😗 😙 😚 😋 😛 😝 😜 🤪 🤨 🧐 🤓 😎 🥳 😏 😒 😞 😔 😟 😕 🙁 😣 😖 😫 😩 🥺 😢 😭 😤 😠 😡 🤬 🤯 😳 🥵 🥶 😱 😨 😰 😥 😓 🤗 🤔 🫡 🤭 🤫 🤥 😶 😐 😑 😬 🙄 😯 😦 😧 😮 😲 🥱 😴 🤤 😪 😵 🤐 🥴 🤢 🤮 🤧 😷 🤒 🤕 🤑 🤠 😈 👿 💀 👻 👽 🤖 💩 😺 😸 😹 😻 😼 😽 🙀 😿 😾",
    },
    {
      title: "Жесты",
      list: "👍 👎 👌 🤌 🤏 ✌️ 🤞 🫰 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ ✋ 🤚 🖐 🖖 👋 🤝 🙏 👏 🙌 🫶 👐 🤲 💪 🦾 ✍️ 💅 🤳 👀 👁 🧠 🫀 👂 👃 👅 👄 💋",
    },
    {
      title: "Сердца",
      list: "❤️ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 💔 ❣️ 💕 💞 💓 💗 💖 💘 💝 💟 ❤️‍🔥 ❤️‍🩹 🔥 ✨ 🌟 ⭐ 💫 💥 💯",
    },
    {
      title: "Животные и природа",
      list: "🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐨 🐯 🦁 🐮 🐷 🐸 🐵 🙈 🙉 🙊 🐔 🐧 🐦 🦆 🦅 🦉 🐺 🐗 🐴 🦄 🐝 🦋 🐌 🐞 🐢 🐍 🐙 🦀 🐠 🐬 🐳 🦈 🌵 🌲 🌴 🌱 🍀 🍁 🌸 🌹 🌻 🌞 🌙 ⛅ 🌈 ❄️ ☔ 🌊",
    },
    {
      title: "Еда",
      list: "🍏 🍎 🍐 🍊 🍋 🍌 🍉 🍇 🍓 🫐 🍒 🍑 🥭 🍍 🥥 🥝 🍅 🥑 🥦 🌽 🥕 🥔 🍞 🧀 🥚 🍳 🥓 🍗 🍔 🍟 🍕 🌭 🌮 🍣 🍜 🍝 🍰 🎂 🍩 🍪 🍫 🍬 🍿 ☕ 🍵 🧃 🥤 🍺 🍷 🥂",
    },
    {
      title: "Занятия и предметы",
      list: "⚽ 🏀 🏈 🎾 🏐 🎮 🕹 🎲 🎯 🎳 🎸 🎧 🎤 🎬 🎨 🏆 🥇 🎁 🎉 🎊 🎈 💻 ⌨️ 🖥 📱 📷 💡 🔦 📚 📝 ✏️ 📌 📎 🔑 🔒 💰 💳 ⏰ 🚗 ✈️ 🚀 🏠 ⛺",
    },
    {
      title: "Символы",
      list: "✅ ❌ ⭕ ❗ ❓ ‼️ ⁉️ 💤 🆗 🆒 🆕 🔝 ➕ ➖ ✖️ ➗ ♾ 💲 ©️ ®️ ™️ 🔴 🟠 🟡 🟢 🔵 🟣 ⚫ ⚪ ⬆️ ⬇️ ⬅️ ➡️ 🔄 🔁 ▶️ ⏸ ⏹",
    },
  ];

  function loadRecent(): string[] {
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
      if (!Array.isArray(parsed)) return [];
      return [...new Set(parsed.filter((emoji): emoji is string => typeof emoji === "string" && emoji.length > 0))].slice(0, RECENT_MAX);
    } catch {
      return [];
    }
  }
  let recent = $state<string[]>(loadRecent());
  let panel = $state<HTMLDivElement>();
  let invoker: HTMLElement | null = null;

  function emojiButtons(): HTMLButtonElement[] {
    return panel ? [...panel.querySelectorAll<HTMLButtonElement>("button[data-emoji]")] : [];
  }

  function makeCurrent(target: HTMLButtonElement) {
    for (const button of emojiButtons()) button.tabIndex = button === target ? 0 : -1;
  }

  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const first = emojiButtons()[0];
    if (first) {
      makeCurrent(first);
      first.focus();
    } else {
      panel?.focus();
    }
    return () => {
      if (invoker?.isConnected) invoker.focus();
    };
  });

  function trapTab(event: KeyboardEvent) {
    if (!panel) return;
    const items = emojiButtons().filter((button) => button.tabIndex === 0 && !button.disabled);
    if (items.length === 0) {
      event.preventDefault();
      panel.focus();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    const outside = !panel.contains(active);
    if (event.shiftKey && (active === first || outside)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || outside)) {
      event.preventDefault();
      first.focus();
    }
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      onclose();
    } else if (event.key === "Tab") {
      trapTab(event);
    }
  }

  function navigate(event: KeyboardEvent) {
    const keys = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"];
    if (!keys.includes(event.key)) return;
    const buttons = emojiButtons();
    if (buttons.length === 0) return;
    const active = document.activeElement as HTMLButtonElement;
    const at = Math.max(0, buttons.indexOf(active));
    let next = at;
    switch (event.key) {
      case "ArrowLeft":
        next = Math.max(0, at - 1);
        break;
      case "ArrowRight":
        next = Math.min(buttons.length - 1, at + 1);
        break;
      case "ArrowUp":
        next = Math.max(0, at - 8);
        break;
      case "ArrowDown":
        next = Math.min(buttons.length - 1, at + 8);
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = buttons.length - 1;
        break;
    }
    event.preventDefault();
    event.stopPropagation();
    makeCurrent(buttons[next]);
    buttons[next].focus();
  }

  function pick(emoji: string) {
    recent = [emoji, ...recent.filter((e) => e !== emoji)].slice(0, RECENT_MAX);
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify(recent));
    } catch {
      // Not remembered; fine.
    }
    onpick(emoji);
    // The panel is modal: after a pick both the composer focus and Tab must
    // return to the chat, not stay trapped in the grid.
    onclose();
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="emoji-backdrop" onclick={onclose} role="presentation"></div>
<div
  class="emoji-panel"
  role="dialog"
  aria-modal="true"
  aria-label="Эмодзи"
  tabindex="-1"
  bind:this={panel}
  onkeydown={navigate}
>
  {#if recent.length > 0}
    <p class="group">Недавние</p>
    <div class="grid">
      {#each recent as emoji (emoji)}
        <button
          data-emoji={emoji}
          aria-label={`Эмодзи ${emoji}`}
          title={`Вставить ${emoji}`}
          tabindex={-1}
          onfocus={(event) => makeCurrent(event.currentTarget)}
          onclick={() => pick(emoji)}
        >{emoji}</button>
      {/each}
    </div>
  {/if}
  {#each GROUPS as group (group.title)}
    <p class="group">{group.title}</p>
    <div class="grid">
      {#each group.list.split(" ") as emoji, index (index)}
        <button
          data-emoji={emoji}
          aria-label={`Эмодзи ${emoji}`}
          title={`Вставить ${emoji}`}
          tabindex={-1}
          onfocus={(event) => makeCurrent(event.currentTarget)}
          onclick={() => pick(emoji)}
        >{emoji}</button>
      {/each}
    </div>
  {/each}
</div>

<style>
  .emoji-backdrop {
    position: fixed;
    inset: 0;
    z-index: 24;
  }

  .emoji-panel {
    position: absolute;
    bottom: 60px;
    left: max(12px, calc((100% - 820px) / 2 + 16px));
    z-index: 25;
    width: min(340px, calc(100% - 24px));
    max-height: 340px;
    padding: 6px 8px 10px;
    overflow-y: auto;
    border-radius: 12px;
    background: var(--bg-raised);
    box-shadow: 0 8px 30px rgb(0 0 0 / 45%);
  }

  .group {
    margin: 8px 4px 4px;
    color: var(--text-dim);
    font-size: 12.5px;
    font-weight: 600;
  }

  .grid {
    display: grid;
    grid-template-columns: repeat(8, 1fr);
  }

  .grid button {
    height: 36px;
    padding: 0;
    border: none;
    border-radius: 8px;
    background: transparent;
    font-size: 22px;
    line-height: 1;
  }

  .grid button:hover {
    background: var(--bg-hover);
  }

  .grid button:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  @media (prefers-reduced-motion: reduce) {
    .emoji-panel,
    .grid button {
      animation: none;
      transition: none;
      scroll-behavior: auto;
    }
  }
</style>
