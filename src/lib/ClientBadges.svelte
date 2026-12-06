<script lang="ts">
  import { getContext } from "svelte";
  import { badgesForPeer, LOCAL_KYUS_ACCOUNTS, type ClientBadge } from "./badgeDirectory.svelte";
  import { showToast } from "./notify.svelte";

  let { peerId, localKyus = false }: { peerId: number | null; localKyus?: boolean } = $props();
  const localAccounts = getContext<() => ReadonlySet<number>>(LOCAL_KYUS_ACCOUNTS);
  const badges = $derived(badgesForPeer(peerId, localKyus || (peerId !== null && localAccounts?.().has(peerId))));

  const details: Record<ClientBadge, { glyph: string; label: string; description: string }> = {
    "kyus-user": {
      glyph: "K",
      label: "Пользователь kyus",
      description: "Этот аккаунт пользуется клиентом kyus.",
    },
    "kyus-supporter": {
      glyph: "K",
      label: "Поддержал kyus",
      description: "Этот аккаунт поддержал разработку kyus.",
    },
    "kyus-admin": {
      glyph: "K",
      label: "Администратор kyus",
      description: "Этот аккаунт принадлежит администратору проекта kyus.",
    },
    "extera-supporter": {
      glyph: "↗",
      label: "Поддержал exteraGram",
      description: "Этот аккаунт поддержал разработку exteraGram.",
    },
    "extera-developer": {
      glyph: "↗",
      label: "Команда exteraGram",
      description: "Этот аккаунт принадлежит разработчику exteraGram.",
    },
  };

</script>

{#if badges.length}
  <span class="client-badges">
    {#each badges as badge (badge)}
      {@const detail = details[badge]}
      <button type="button" class="client-badge" data-badge={badge}
        aria-label={detail.label}
        onclick={(event) => {
          event.stopPropagation();
          showToast(detail.description, "info", 4200);
        }}
      >{detail.glyph}</button>
    {/each}
  </span>
{/if}

<style>
  .client-badges {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 3px;
    vertical-align: middle;
  }

  .client-badge {
    position: relative;
    display: grid;
    place-items: center;
    flex: none;
    min-width: 19px;
    height: 19px;
    padding: 0 3px;
    border: 1px solid color-mix(in srgb, currentColor 28%, transparent);
    border-radius: 6px;
    background: color-mix(in srgb, var(--badge-ink, var(--text)) 11%, var(--bg-raised));
    color: var(--badge-ink, var(--text));
    font-size: calc(11.5px * min(var(--text-scale, var(--scale, 1)), 1.15));
    font-weight: 750;
    line-height: 1;
    cursor: pointer;
    transition: background 140ms ease, border-color 140ms ease;
  }

  .client-badge::before {
    content: "";
    position: absolute;
    inset: -3px;
    border-radius: inherit;
  }

  .client-badge:hover {
    background: color-mix(in srgb, var(--badge-ink, var(--text)) 20%, var(--bg-raised));
  }

  .client-badge[data-badge="kyus-supporter"] {
    --badge-ink: #edbf65;
  }

  .client-badge[data-badge="kyus-admin"] {
    --badge-ink: #ff9099;
  }

  .client-badge[data-badge^="extera-"] {
    --badge-ink: #8ac8ec;
  }

  :global(:root[data-theme="light"]) .client-badge[data-badge="kyus-supporter"] {
    --badge-ink: #7f4f00;
  }

  :global(:root[data-theme="light"]) .client-badge[data-badge="kyus-admin"] {
    --badge-ink: #ac2036;
  }

  :global(:root[data-theme="light"]) .client-badge[data-badge^="extera-"] {
    --badge-ink: #175c86;
  }
</style>
