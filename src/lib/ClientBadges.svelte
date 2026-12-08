<script lang="ts">
  import Icon, { type IconName } from "./Icon.svelte";
  import { getContext } from "svelte";
  import Logo from "./Logo.svelte";
  import { badgesForPeer, LOCAL_PROJECT_ALPHA_ACCOUNTS, type ClientBadge } from "./badgeDirectory.svelte";
  import { showToast } from "./notify.svelte";

  let { peerId, localProjectAlpha = false }: { peerId: number | null; localProjectAlpha?: boolean } = $props();
  const localAccounts = getContext<() => ReadonlySet<number>>(LOCAL_PROJECT_ALPHA_ACCOUNTS);
  const badges = $derived(badgesForPeer(peerId, localProjectAlpha || (peerId !== null && localAccounts?.().has(peerId))));

  const details: Record<ClientBadge, { icon: IconName | "alpha"; label: string; description: string }> = {
    "project_alpha-user": {
      icon: "alpha",
      label: "Пользователь project_alpha",
      description: "Этот аккаунт пользуется клиентом project_alpha.",
    },
    "project_alpha-supporter": {
      icon: "alpha",
      label: "Поддержал project_alpha",
      description: "Этот аккаунт поддержал разработку project_alpha.",
    },
    "project_alpha-admin": {
      icon: "alpha",
      label: "Администратор project_alpha",
      description: "Этот аккаунт принадлежит администратору проекта project_alpha.",
    },
    "extera-supporter": {
      icon: "external",
      label: "Поддержал exteraGram",
      description: "Этот аккаунт поддержал разработку exteraGram.",
    },
    "extera-developer": {
      icon: "external",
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
      >
        {#if detail.icon === "alpha"}
          <Logo size={13} />
        {:else}
          <Icon name={detail.icon} size={13} tone="solid" />
        {/if}
      </button>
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
    width: 19px;
    height: 19px;
    padding: 0;
    border: 1px solid color-mix(in srgb, currentColor 28%, transparent);
    border-radius: 6px;
    background: color-mix(in srgb, var(--badge-ink, var(--text)) 11%, var(--bg-raised));
    color: var(--badge-ink, var(--text));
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

  .client-badge[data-badge="project_alpha-supporter"] {
    --badge-ink: #edbf65;
  }

  .client-badge[data-badge="project_alpha-admin"] {
    --badge-ink: #ff9099;
  }

  .client-badge[data-badge^="extera-"] {
    --badge-ink: #8ac8ec;
  }

  :global(:root[data-theme="light"]) .client-badge[data-badge="project_alpha-supporter"] {
    --badge-ink: #7f4f00;
  }

  :global(:root[data-theme="light"]) .client-badge[data-badge="project_alpha-admin"] {
    --badge-ink: #ac2036;
  }

  :global(:root[data-theme="light"]) .client-badge[data-badge^="extera-"] {
    --badge-ink: #175c86;
  }
</style>
