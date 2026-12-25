import { flushSync, tick } from "svelte";
import { render } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { activateAccount, formatCount, formatTime, type Message, type PeerInfo } from "../lib/ipc";
import { localToday } from "../lib/activityCalendar";
import { ALPHA_SMALL_ICONS } from "../lib/alphaSmallIconPaths";
import { ICON_PATHS } from "../lib/iconPaths";
import { settings } from "../lib/settings.svelte";
import { clearLookerSlot, notifyPeerActivitySignal, recordLookerEvent } from "../lib/theLooker.svelte";
import { acceptBlockedPeers } from "../lib/moderation.svelte";
import { toastState } from "../lib/notify.svelte";
import { onTestCleanup } from "../lib/test-setup/cleanup";
import { makeMessage } from "../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../lib/test-setup/tauri";
import InfoPanel from "./InfoPanel.svelte";

function makePeerInfo(
  id: number,
  media: PeerInfo["media"] = [{ kind: "file", count: 1 }],
  overrides: Partial<PeerInfo> = {},
): PeerInfo {
  return {
    id,
    kind: "user",
    title: `Peer ${id}`,
    photoId: null,
    username: null,
    phone: null,
    about: "",
    members: null,
    online: null,
    birthday: null,
    commonChats: null,
    inviteLink: null,
    muted: false,
    media,
    telegramWarnings: null,
    ...overrides,
  };
}

function mountPanel(peerId = 7, options: { summary?: Pick<PeerInfo, "id" | "title" | "kind" | "photoId">; docked?: boolean; canpin?: boolean; onpinchange?: (pinned: boolean) => void; onmuted?: (muted: boolean) => void; onopenchat?: (target: { id: number }) => void; ondeletechat?: () => void } = {}) {
  const target = document.createElement("div");
  document.body.append(target);
  const view = render(InfoPanel, {
    target,
    props: {
      peerId,
      summary: options.summary,
      slot: "111",
      docked: options.docked ?? false,
      canpin: options.canpin ?? false,
      onpinchange: options.onpinchange,
      onclose: vi.fn(),
      onmuted: options.onmuted ?? vi.fn(),
      onopenchat: options.onopenchat,
      ondeletechat: options.ondeletechat,
    },
  });
  flushSync();
  onTestCleanup(view.unmount);
  return view;
}

async function settle(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

function buttonContaining(target: HTMLElement, text: string): HTMLButtonElement {
  const button = [...target.querySelectorAll("button")].find((candidate) =>
    candidate.textContent?.includes(text),
  );
  if (!button) throw new Error(`button containing ${text} is not rendered`);
  return button as HTMLButtonElement;
}

function setVisibility(value: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => value,
  });
}

beforeEach(() => {
  activateAccount("111");
  settings.scamRegistryEnabled = false;
  settings.linkGuardMode = "warn";
  settings.linkGuardAllowlist = [];
  stubCommand("contact_last_seen", null);
  stubCommand("scam_registry_lookup", null);
  Object.defineProperty(window, "requestIdleCallback", { configurable: true, value: undefined });
  Object.defineProperty(window, "cancelIdleCallback", { configurable: true, value: undefined });
});

describe("profile navigation and activity", () => {
  it("places one music control under the identity chips and never preloads its playlist or audio", async () => {
    const music = { id: "s1", title: "Берег", artist: "Розовые рассветы", cover: null, duration: 24, position: 0 };
    stubCommand("peer_info", makePeerInfo(7, [], { username: "anna", commonChats: 2,
      showcase: { music, giftCount: 0, channel: null, accent: null, darkAccent: null } }));
    const view = mountPanel(7, { onopenchat: vi.fn() });
    await settle();
    const header = view.container.querySelector(".hero-identifiers")!;
    expect(header.nextElementSibling?.classList.contains("profile-features")).toBe(true);
    expect(header.nextElementSibling?.firstElementChild?.getAttribute("aria-label")).toBe("Музыка профиля");
    expect(view.container.querySelectorAll(".profile-music")).toHaveLength(1);
    expect(view.container.querySelector(".profile-details .profile-music")).toBeNull();
    expect(callsOf("profile_music_url")).toHaveLength(0);
    expect(callsOf("profile_music")).toHaveLength(0);
    const groups = view.getByRole("button", { name: /Общие группы.*2/ });
    expect(groups.querySelector(".profile-group-count")?.nextElementSibling?.classList.contains("arrow")).toBe(true);
    expect(groups.getAttribute("aria-expanded")).toBe("false");
    expect(groups.closest(".contact-basics")).not.toBeNull();
    expect(view.container.querySelector(".profile-details .common-groups")).toBeNull();
    expect(callsOf("profile_common_groups")).toHaveLength(0);
    stubCommand("peer_info", makePeerInfo(8, []));
    await view.rerender({ peerId: 8 });
    await settle();
    expect(view.container.querySelector(".profile-music")).toBeNull();
  });

  it.each([
    { hasChannel: true, hasMusic: true, canOpen: true, expected: ["Личный канал: Канал «Альфа»", "Музыка профиля"] },
    { hasChannel: true, hasMusic: false, canOpen: true, expected: ["Личный канал: Канал «Альфа»"] },
    { hasChannel: false, hasMusic: true, canOpen: true, expected: ["Музыка профиля"] },
    { hasChannel: false, hasMusic: false, canOpen: true, expected: [] },
    { hasChannel: true, hasMusic: true, canOpen: false, expected: ["Музыка профиля"] },
    { hasChannel: true, hasMusic: false, canOpen: false, expected: [] },
  ])("keeps the identity feature order and no empty strip for channel=$hasChannel, music=$hasMusic, navigate=$canOpen", async ({ hasChannel, hasMusic, canOpen, expected }) => {
    const channel = { id: -10, title: "Канал «Альфа»", photoId: null };
    const music = { id: "s1", title: "Трек", artist: "Автор", cover: null, duration: 24, position: 0 };
    const onopenchat = vi.fn();
    stubCommand("peer_info", makePeerInfo(7, [], { username: "anna",
      showcase: { music: hasMusic ? music : null, channel: hasChannel ? channel : null, giftCount: 0, accent: null, darkAccent: null } }));
    const view = mountPanel(7, { onopenchat: canOpen ? onopenchat : undefined });
    await settle();
    const features = view.container.querySelector(".hero .profile-features");
    const labels = [...(features?.children ?? [])].map(el => el.getAttribute("aria-label"));
    expect(labels).toEqual(expected);
    expect(Boolean(features)).toBe(expected.length > 0);
    expect(Boolean(features?.classList.contains("paired"))).toBe(expected.length === 2);
    expect(view.container.querySelector(".profile-details .profile-channel, .profile-details .profile-music")).toBeNull();
    if (hasChannel && canOpen) {
      const button = view.getByRole("button", { name: "Личный канал: Канал «Альфа»" });
      button.click();
      expect(onopenchat).toHaveBeenLastCalledWith({ ...channel, kind: "channel" });
    }
    expect(callsOf("profile_music")).toHaveLength(0);
    expect(callsOf("profile_music_url")).toHaveLength(0);
  });

  it("does not revive a stale personal channel when changing profiles or masking", async () => {
    const channel = { id: -10, title: "Мой закрытый канал", photoId: null };
    const data = (id: number) => makePeerInfo(id, [], { showcase: { music: null, channel, giftCount: 0, accent: null, darkAccent: null } });
    const onopenchat = vi.fn();
    stubCommand("peer_info", data(7));
    const previousStreamerMode = settings.streamerMode;
    try {
      settings.streamerMode = false;
      const view = mountPanel(7, { onopenchat });
      await settle();
      const old = view.getByRole("button", { name: /Личный канал/ });
      stubCommand("peer_info", data(8));
      await view.rerender({ peerId: 8 });
      await settle();
      old.click();
      expect(onopenchat).not.toHaveBeenCalled();
      const fresh = view.getByRole("button", { name: /Личный канал/ });
      settings.streamerMode = true;
      await settle();
      expect(view.container.textContent).not.toContain(channel.title);
      expect(view.container.querySelector(".profile-features")).toBeNull();
      fresh.click();
      expect(onopenchat).not.toHaveBeenCalled();
    } finally { settings.streamerMode = previousStreamerMode; }
  });

  it("shows a count without a chevron or dead action when the common groups list is not available", async () => {
    stubCommand("peer_info", makePeerInfo(7, [], { commonChats: 12 }));
    const view = mountPanel();
    await settle();
    const row = view.container.querySelector(".common-groups-static")!;
    expect(row.closest(".contact-basics")).not.toBeNull();
    expect(view.container.querySelectorAll(".common-groups-static")).toHaveLength(1);
    expect(row.querySelector("dt")?.textContent?.trim()).toBe("Общие группы");
    expect(row.querySelector("dd")?.textContent?.trim()).toBe("12");
    expect(row.querySelector("button, .arrow")).toBeNull();
    expect(callsOf("profile_common_groups")).toHaveLength(0);
  });

  it.each([
    { phone: "79001234567", username: "anna", birthday: "14.03", paired: true, oneIdentifier: false, soloIdentifier: false, soloDate: false, order: ["phone-row", "username-row", "birthday-row", "registration-row", "about-row", "common-groups"] },
    { phone: null, username: "anna", birthday: "14.03", paired: true, oneIdentifier: true, soloIdentifier: true, soloDate: false, order: ["username-row", "birthday-row", "registration-row", "about-row", "common-groups"] },
    { phone: "79001234567", username: null, birthday: "14.03", paired: true, oneIdentifier: true, soloIdentifier: true, soloDate: false, order: ["phone-row", "birthday-row", "registration-row", "about-row", "common-groups"] },
    { phone: null, username: "anna", birthday: null, paired: false, oneIdentifier: true, soloIdentifier: false, soloDate: false, order: ["username-row", "registration-row", "about-row", "common-groups"] },
    { phone: "79001234567", username: "anna", birthday: null, paired: false, oneIdentifier: false, soloIdentifier: false, soloDate: true, order: ["phone-row", "username-row", "registration-row", "about-row", "common-groups"] },
  ])("keeps birthday and approximate registration in contact order for phone=$phone username=$username birthday=$birthday", async ({ phone, username, birthday, paired, oneIdentifier, soloIdentifier, soloDate, order }) => {
    stubCommand("peer_info", makePeerInfo(7, [], { phone, username, birthday, about: "О себе", commonChats: 2, inviteLink: "https://t.me/+entry" }));
    const view = mountPanel(7, { onopenchat: vi.fn() });
    await settle();
    const card = view.container.querySelector(".contact-basics")!;
    expect(card.classList.contains("dates-paired")).toBe(paired);
    expect(card.classList.contains("one-identifier")).toBe(oneIdentifier);
    expect(card.classList.contains("solo-identifier")).toBe(soloIdentifier);
    expect(card.classList.contains("solo-date")).toBe(soloDate);
    expect([...card.children].map(element => order.find(name => element.classList.contains(name)))).toEqual(order);
    expect(card.querySelector(".registration-row")?.textContent).toContain("Регистрация (прибл.)");
    expect(view.container.querySelectorAll(".registration-row")).toHaveLength(1);
    expect(view.container.querySelectorAll(".common-groups")).toHaveLength(1);
    const invite = view.getByRole("button", { name: "https://t.me/+entry" });
    expect(invite.closest(".profile-details")).not.toBeNull();
    expect(card.contains(invite)).toBe(false);
  });

  it("renders a contact card for registration alone without adding empty metadata", async () => {
    stubCommand("peer_info", makePeerInfo(7, []));
    const view = mountPanel();
    await settle();
    const card = view.container.querySelector(".contact-basics")!;
    expect([...card.children]).toHaveLength(1);
    expect(card.firstElementChild?.classList.contains("registration-row")).toBe(true);
    expect(card.classList.contains("solo-date")).toBe(true);
    expect(card.classList.contains("solo-identifier")).toBe(false);
    expect(card.querySelector(".registration-row")?.textContent).toContain("Регистрация (прибл.)");
  });

  it("marks a public channel username as a solo identifier and never uses solid-fill .accent-bg on the panel", async () => {
    const prevAccentBg = settings.profileAccentBackground;
    settings.profileAccentBackground = true;
    stubCommand("peer_info", makePeerInfo(55, [], {
      kind: "channel",
      title: "Новости",
      username: "news_channel",
      about: "Описание канала",
    }));
    try {
      const view = mountPanel(55);
      await settle();
      const panel = view.container.querySelector<HTMLElement>(".panel")!;
      expect(panel.classList.contains("profile-accent-bg")).toBe(true);
      expect(panel.classList.contains("accent-bg")).toBe(false);

      const card = view.container.querySelector(".contact-basics")!;
      expect(card.classList.contains("solo-identifier")).toBe(true);
      expect(card.classList.contains("solo-date")).toBe(false);

      settings.profileAccentBackground = false;
      await settle();
      expect(panel.classList.contains("profile-accent-bg")).toBe(false);
      expect(panel.classList.contains("accent-bg")).toBe(false);
    } finally {
      settings.profileAccentBackground = prevAccentBg;
    }
  });

  it("keeps common groups disclosure keyboard focus and privacy within the moved contact card", async () => {
    const group = { id: -29, title: "Тестовая группа", photoId: null };
    const visit = vi.fn();
    const close = vi.fn();
    stubCommand("peer_info", makePeerInfo(7, [], { commonChats: 1 }));
    stubCommand("profile_common_groups", { groups: [group], nextMaxId: null });
    const view = mountPanel(7, { onopenchat: visit });
    await view.rerender({ onclose: close });
    await settle();
    const toggle = view.getByRole("button", { name: /Общие группы/ });
    expect(toggle.closest(".contact-basics")).not.toBeNull();
    toggle.focus();
    toggle.click();
    await settle();
    expect(view.getByRole("button", { name: group.title })).toBeTruthy();
    view.getByRole("button", { name: group.title }).focus();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await settle();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle);
    expect(close).not.toHaveBeenCalled();
    toggle.click();
    await settle();
    view.getByRole("button", { name: group.title }).click();
    expect(visit).toHaveBeenLastCalledWith({ ...group, kind: "group" });
    view.getByRole("button", { name: "Активность" }).click();
    await settle();
    expect(toggle.closest("[hidden][inert]")).not.toBeNull();
    expect(view.queryByRole("button", { name: /Общие группы/ })).toBeNull();
  });

  it("keeps activity navigation compact and exposes delete beside block actions", async () => {
    const ondeletechat = vi.fn();
    stubCommand("peer_info", makePeerInfo(7, [{ kind: "media", count: 24 }, { kind: "file", count: 6 }, { kind: "link", count: 11 }, { kind: "voice", count: 8 }, { kind: "audio", count: 4 }]));
    stubCommand("moderation_blocked_peers", { ready: true, revision: 1, peers: [] });
    const { container } = mountPanel(7, { ondeletechat });
    await settle();

    const nav = container.querySelector<HTMLElement>("nav.library")!;
    buttonContaining(nav, "Активность").click();
    await settle();
    expect(nav.classList.contains("activity")).toBe(true);
    expect(container.querySelector(".activity-navigation")).not.toBeNull();
    expect(nav.querySelectorAll(".tab-strip button")).toHaveLength(6);

    // Profile details (including delete/block actions) are hidden and inert on Activity.
    const details = container.querySelector<HTMLElement>(".profile-details")!;
    expect(details.hidden).toBe(true);
    expect(details.hasAttribute("inert")).toBe(true);

    // Return to Profile via the accessible navigation button before clicking delete.
    buttonContaining(nav, "Профиль").click();
    await settle();
    expect(details.hidden).toBe(false);
    expect(details.hasAttribute("inert")).toBe(false);

    const actions = container.querySelector<HTMLElement>(".chat-actions")!;
    const remove = buttonContaining(actions, "Удалить чат");
    expect(actions.contains(buttonContaining(actions, "Заблокировать"))).toBe(true);
    expect(remove.closest(".media-viewer")).toBeNull();
    remove.click();
    expect(ondeletechat).toHaveBeenCalledTimes(1);
  });

  it("keeps group management, participants, and leave in one actionable list", async () => {
    const ondeletechat = vi.fn();
    const group = makePeerInfo(200, [], { kind: "group", title: "Test group", members: 3 });
    stubCommand("peer_info", group);
    stubCommand("group_members", []);
    const { container } = mountPanel(200, { summary: group, ondeletechat });
    await settle();

    const card = container.querySelector<HTMLElement>(".profile-action-list")!;
    expect(card).not.toBeNull();
    const rights = buttonContaining(card, "Права и управление");
    const members = buttonContaining(card, "Участники");
    const leave = buttonContaining(card, "Покинуть группу");
    expect([rights, members, leave].every(button => !!button.querySelector(".ico"))).toBe(true);
    expect(members.getAttribute("aria-expanded")).toBe("false");
    members.click();
    await settle();
    expect(members.getAttribute("aria-expanded")).toBe("true");
    expect(members.textContent).toContain("Скрыть");
    expect(card.contains(buttonContaining(card, "Обновить список"))).toBe(true);
    leave.click();
    expect(ondeletechat).toHaveBeenCalledTimes(1);
  });

  it("expands the latest action beside the avatar with one exact visit and a separate observation", async () => {
    const enabled = settings.theLookerEnabled;
    const at = Math.floor(Date.now() / 1000) - 60;
    const peer = makePeerInfo(7, []);
    const summary = { ...peer, presence: { kind: "offline" as const, at } };
    stubCommand("peer_info", peer);
    settings.theLookerEnabled = true;
    try {
      recordLookerEvent("111", 7, { peerId: 7, chatTitle: "Alice", direct: true, action: "status", at: at * 1000, source: "telegram-status" });
      recordLookerEvent("111", 7, { peerId: 7, chatTitle: "Alice", direct: true, action: "typing", at: (at + 30) * 1000 });
      const { container } = mountPanel(7, { summary });
      await settle();
      const button = container.querySelector<HTMLButtonElement>(".hero .profile-name .activity-peek")!;
      expect(button.textContent).toContain("(~");
      expect(button.getAttribute("aria-expanded")).toBe("false");
      button.click();
      await settle();
      expect(button.getAttribute("aria-expanded")).toBe("true");
      const rows = container.querySelectorAll(".evidence-row");
      expect(rows).toHaveLength(2);
      expect(rows[0].textContent).toContain("TheLooker · Личная переписка");
      expect(rows[1].textContent).toContain("Точный статус Telegram");
      expect(rows[1].querySelector("time")?.dateTime).toBe(new Date(at * 1000).toISOString());
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      button.click();
      await settle();
      expect(button.getAttribute("aria-expanded")).toBe("false");
      expect(container.querySelector(".presence-evidence")).toBeNull();
      settings.theLookerEnabled = false;
      await settle();
      expect(button.textContent).toMatch(/^\([^~]/); // Exact Telegram offline time.
    } finally {
      settings.theLookerEnabled = enabled;
      clearLookerSlot("111");
    }
  });

  it("keeps TheLooker expanded after a long press (>1s) without closing on release click", async () => {
    const enabled = settings.theLookerEnabled;
    settings.theLookerEnabled = true;
    vi.useFakeTimers();
    const at = Math.floor(Date.now() / 1000);
    vi.setSystemTime(at * 1000);
    stubCommand("peer_info", makePeerInfo(7, []));
    recordLookerEvent("111", 7, { peerId: 7, chatTitle: "Alice", direct: true, action: "typing", at: (at - 10) * 1000 });
    const { container, unmount } = mountPanel(7);
    try {
      await settle();
      const button = container.querySelector<HTMLButtonElement>(".activity-peek")!;
      expect(button.getAttribute("aria-expanded")).toBe("false");
      button.dispatchEvent(new PointerEvent("pointerdown", { button: 0, clientX: 10, clientY: 10, bubbles: true }));
      vi.advanceTimersByTime(1200);
      await settle();
      expect(button.getAttribute("aria-expanded")).toBe("true");
      button.dispatchEvent(new PointerEvent("pointerup", { button: 0, clientX: 10, clientY: 10, bubbles: true }));
      button.dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true }));
      await settle();
      expect(button.getAttribute("aria-expanded")).toBe("true");
      expect(container.querySelector(".presence-evidence")).not.toBeNull();
    } finally {
      unmount();
      clearLookerSlot("111");
      settings.theLookerEnabled = enabled;
      vi.useRealTimers();
    }
  });

  it("keeps fresh observations visible between the parent's coarse clock ticks", async () => {
    const enabled = settings.theLookerEnabled;
    settings.theLookerEnabled = true;
    vi.useFakeTimers();
    const at = Math.floor(Date.now() / 1000);
    vi.setSystemTime(at * 1000);
    stubCommand("peer_info", makePeerInfo(7, []));
    const view = render(InfoPanel, { props: { peerId: 7, slot: "111", now: at, onclose: () => {}, onmuted: () => {} } });
    onTestCleanup(view.unmount);
    try {
      await settle();
      vi.setSystemTime((at + 5) * 1000);
      recordLookerEvent("111", 7, { peerId: 7, chatTitle: "Alice", direct: true, action: "typing", at: (at + 5) * 1000 });
      await settle();
      const button = view.container.querySelector<HTMLButtonElement>(".activity-peek");
      expect(button).not.toBeNull();
      button!.click();
      await settle();
      expect(view.container.querySelector(".evidence-row time")?.getAttribute("datetime")).toBe(new Date((at + 5) * 1000).toISOString());
      // Replacing the per-chat observation must not remove the button either.
      vi.setSystemTime((at + 10) * 1000);
      recordLookerEvent("111", 7, { peerId: 7, chatTitle: "Alice", direct: true, action: "voice", at: (at + 10) * 1000 });
      await settle();
      expect(view.container.querySelector(".evidence-row")?.textContent).toContain("Запись голосового");
    } finally {
      view.unmount();
      clearLookerSlot("111");
      settings.theLookerEnabled = enabled;
      vi.useRealTimers();
    }
  });

  it("refreshes cached approximate activity while open only for the matching account slot", async () => {
    vi.useFakeTimers();
    const at = Math.floor(Date.now() / 1000);
    vi.setSystemTime(at * 1000);
    let approxCalls = 0;
    stubCommand("peer_info", makePeerInfo(7, []));
    stubCommand("user_approx_activity", () => {
      approxCalls += 1;
      return approxCalls === 1
        ? { at: at - 600, source: "dm", chatTitle: null }
        : { at: at - 5, source: "read", chatTitle: null };
    });
    const { container, unmount } = mountPanel(7);
    try {
      await settle();
      vi.advanceTimersByTime(10);
      await settle();
      expect(approxCalls).toBe(1);
      const peek = container.querySelector<HTMLButtonElement>(".activity-peek")!;
      peek.click();
      await settle();
      expect(container.querySelector(".evidence-row time")?.getAttribute("datetime")).toBe(new Date((at - 600) * 1000).toISOString());

      // Activity for another account slot must not trigger a refresh.
      notifyPeerActivitySignal("222", 7);
      await settle();
      vi.advanceTimersByTime(250);
      await settle();
      expect(approxCalls).toBe(1);

      // Matching slot DM/read signal refreshes observedActivity without reopening.
      notifyPeerActivitySignal("111", 7);
      await settle();
      vi.advanceTimersByTime(200);
      await settle();
      expect(approxCalls).toBe(2);
      expect(container.querySelector(".evidence-row time")?.getAttribute("datetime")).toBe(new Date((at - 5) * 1000).toISOString());
      expect(container.querySelector(".evidence-row")?.textContent).toContain("Отметка о прочтении");
    } finally {
      unmount();
      clearLookerSlot();
      vi.useRealTimers();
    }
  });

  it("renders Telegram emoji status beside the profile title and clears it on expiry", async () => {
    const now = Math.floor(Date.now() / 1000);
    stubCommand(
      "peer_info",
      makePeerInfo(7, [], {
        emojiStatus: {
          documentId: "9007199254740993",
          kind: "collectible",
          until: now + 60,
          title: "Plush Pepe",
          slug: "PlushPepe-1",
        },
      }),
    );
    const view = render(InfoPanel, {
      props: { peerId: 7, slot: "111", now, onclose: () => {}, onmuted: () => {} },
    });
    onTestCleanup(view.unmount);
    await settle();
    const badge = view.container.querySelector<HTMLElement>(".name-line .profile-emoji-status");
    expect(badge).not.toBeNull();
    expect(badge?.classList.contains("collectible")).toBe(true);
    expect(badge?.getAttribute("aria-label")).toContain("Plush Pepe");

    // Once `now` reaches `until`, the expired emoji status disappears.
    await view.rerender({ peerId: 7, slot: "111", now: now + 60, onclose: () => {}, onmuted: () => {} });
    await settle();
    expect(view.container.querySelector(".profile-emoji-status")).toBeNull();
  });

  it("hides emoji status on Saved Messages when profile is false", async () => {
    const now = Math.floor(Date.now() / 1000);
    stubCommand(
      "peer_info",
      makePeerInfo(7, [], {
        kind: "saved",
        emojiStatus: {
          documentId: "9007199254740993",
          kind: "custom",
          until: now + 60,
        },
      }),
    );
    const savedView = render(InfoPanel, {
      props: { peerId: 7, slot: "111", profile: false, now, onclose: () => {}, onmuted: () => {} },
    });
    onTestCleanup(savedView.unmount);
    await settle();
    expect(savedView.container.querySelector(".hero h2")?.textContent).toBe("Избранное");
    expect(savedView.container.querySelector(".profile-emoji-status")).toBeNull();
  });

  it("keeps the existing source focused when a newer row is inserted", async () => {
    const prev = settings.theLookerEnabled;
    settings.theLookerEnabled = true;
    const at = Date.now() - 40_000;
    stubCommand("peer_info", makePeerInfo(7, []));
    try {
      recordLookerEvent("111", 7, { peerId: -410, chatTitle: "Первый", action: "reaction", at, messageId: 41, emoji: "⭐" });
      const { container } = mountPanel(7, { onopenchat: vi.fn() });
      await settle();
      container.querySelector<HTMLButtonElement>(".activity-peek")!.click();
      await settle();
      const old = container.querySelector<HTMLButtonElement>(".evidence-jump")!;
      old.focus();
      recordLookerEvent("111", 7, { peerId: -420, chatTitle: "Второй", action: "reaction", at: at + 10_000, messageId: 42, emoji: "❤" });
      await settle();
      const rows = [...container.querySelectorAll<HTMLButtonElement>(".evidence-jump")];
      expect(rows).toHaveLength(2);
      expect(rows[1]).toBe(old);
      expect(document.activeElement).toBe(old);
    } finally { settings.theLookerEnabled = prev; clearLookerSlot(); }
  });

  it("clears a temporary emoji status at its actual deadline before the parent clock ticks", async () => {
    vi.useFakeTimers();
    const t = Math.floor(Date.now() / 1000);
    vi.setSystemTime(t * 1000);
    stubCommand("peer_info", makePeerInfo(7, [], { emojiStatus: { documentId: "777", kind: "collectible", title: "Test", until: t + 2 } }));
    const view = render(InfoPanel, { props: { peerId: 7, slot: "111", now: t, onclose: vi.fn() } });
    try {
      await settle();
      expect(view.container.querySelector(".profile-emoji-status")).toBeTruthy();
      vi.advanceTimersByTime(2001);
      await settle();
      expect(view.container.querySelector(".profile-emoji-status")).toBeNull();
    } finally { view.unmount(); vi.useRealTimers(); }
  });

  it("restores jump-to-source-chat in activity history with slot guard and human-readable reaction labels", async () => {
    const prevLooker = settings.theLookerEnabled;
    settings.theLookerEnabled = true;
    const at = Math.floor(Date.now() / 1000) - 30;
    const onopenchat = vi.fn();
    stubCommand("peer_info", makePeerInfo(7, []));
    try {
      recordLookerEvent("111", 7, {
        peerId: -10042,
        chatTitle: "Дизайн-чат",
        action: "reaction",
        at: at * 1000,
        messageId: 731,
        emoji: "custom:12345",
      });
      recordLookerEvent("111", 7, {
        peerId: -10043,
        chatTitle: "Звёздный чат",
        action: "reaction",
        at: (at - 10) * 1000,
        messageId: 732,
        emoji: "paid",
      });
      const { container } = mountPanel(7, { onopenchat });
      await settle();

      container.querySelector<HTMLButtonElement>(".activity-peek")!.click();
      await settle();
      const rows = [...container.querySelectorAll(".evidence-row")];
      expect(rows).toHaveLength(2);
      expect(rows[0].textContent).toContain("Кастомная реакция");
      expect(rows[0].textContent).not.toContain("custom:12345");
      expect(rows[1].textContent).toContain("Платная реакция (Stars)");
      expect(rows[1].textContent).not.toContain("paid");

      const jump = rows[0].querySelector<HTMLButtonElement>(".evidence-jump")!;
      expect(jump).not.toBeNull();
      jump.click();
      expect(onopenchat).toHaveBeenCalledExactlyOnceWith({
        id: -10042,
        messageId: 731,
        title: "Дизайн-чат",
        resolveKind: true,
      });

      // After switching account, stale panel button must not jump.
      onopenchat.mockClear();
      activateAccount("222");
      jump.click();
      expect(onopenchat).not.toHaveBeenCalled();
    } finally {
      settings.theLookerEnabled = prevLooker;
      clearLookerSlot();
    }
  });

  it.each([
    ["recently", "был(а) недавно"],
    ["week", "был(а) на этой неделе"],
    ["month", "был(а) в этом месяце"],
    ["hidden", "был(а) давно"],
  ] as const)("keeps %s authoritative and labels a local observation, not an exact hidden visit", async (kind, expected) => {
    const current = settings.theLookerEnabled;
    settings.theLookerEnabled = true;
    const now = Math.floor(Date.now() / 1000);
    const observed = now - 7 * 86400;
    const peer = makePeerInfo(7, []);
    stubCommand("peer_info", peer);
    // Previous session received an exact Telegram visit; the current coarse
    // status must not render it as a hidden last-seen instant.
    recordLookerEvent("111", 7, { peerId: 7, chatTitle: "Alice", direct: true, action: "status",
      at: (now - 60) * 1000, source: "telegram-status" });
    recordLookerEvent("111", 7, { peerId: 7, chatTitle: "Alice", direct: true, action: "message", at: observed * 1000 });
    const view = render(InfoPanel, { props: { peerId: 7, slot: "111", now,
      summary: { ...peer, presence: { kind, at: now - 60 } }, onclose: vi.fn() } });
    try {
      await settle();
      const status = view.container.querySelector(".profile-presence")!;
      const peek = status.querySelector<HTMLButtonElement>(".activity-peek")!;
      expect(status.textContent).toContain(expected);
      expect(peek.textContent).toContain("TheLooker");
      expect(peek.textContent).toContain(formatTime(observed));
      expect(peek.textContent).toContain("~");
      expect(peek.getAttribute("aria-label")).toContain("Наблюдение TheLooker");
      expect(view.container.querySelector(".hero.online")).toBeNull();
      peek.click();
      await settle();
      const rows = view.container.querySelectorAll(".evidence-row");
      expect(rows).toHaveLength(1);
      expect(rows[0].querySelector("time")?.dateTime).toBe(new Date(observed * 1000).toISOString());
      expect(rows[0].textContent).not.toContain("Точный статус Telegram");
      settings.theLookerEnabled = false;
      await settle();
      expect(view.container.querySelector(".activity-peek")).toBeNull();
    } finally { view.unmount(); clearLookerSlot(); settings.theLookerEnabled = current; }
  });

  it("does not mistake the persisted timestamp of a coarse status or a future exact visit for evidence", async () => {
    vi.useFakeTimers();
    const now = Math.floor(Date.now() / 1000);
    const peer = makePeerInfo(7, []);
    stubCommand("peer_info", peer);
    stubCommand("contact_last_seen", { kind: "recently", at: now - 600 });
    stubCommand("user_approx_activity", null);
    const view = render(InfoPanel, { props: { peerId: 7, slot: "111", now, onclose: vi.fn() } });
    try {
      await settle();
      await vi.advanceTimersByTimeAsync(10);
      await settle();
      expect(view.container.querySelector(".profile-presence")?.textContent).toContain("был(а) недавно");
      expect(view.container.querySelector(".activity-peek")).toBeNull();
      await view.rerender({ summary: { ...peer, presence: { kind: "offline", at: now + 60 } }, now: now + 120 });
      await settle();
      expect(view.container.querySelector(".profile-presence")?.textContent).toContain("Статус недоступен");
      expect(view.container.querySelector(".activity-peek")).toBeNull();
    } finally { view.unmount(); vi.useRealTimers(); }
  });

  it("labels observed chat activity while rejecting future records and old account data, including under masking", async () => {
    vi.useFakeTimers();
    const now = Math.floor(Date.now() / 1000);
    const current = settings.theLookerEnabled, priorMask = settings.streamerMode;
    settings.theLookerEnabled = true;
    settings.streamerMode = false;
    const peer = makePeerInfo(7, []);
    stubCommand("peer_info", peer);
    stubCommand("user_approx_activity", { at: now - 600, source: "dm", peerId: 7, chatTitle: null });
    recordLookerEvent("111", 7, { peerId: -21, chatTitle: "Future", action: "typing", at: (now + 90) * 1000 });
    recordLookerEvent("222", 7, { peerId: -22, chatTitle: "Other", action: "typing", at: (now - 30) * 1000 });
    const view = render(InfoPanel, { props: { peerId: 7, slot: "111", now: now + 120,
      summary: { ...peer, presence: { kind: "recently", at: 0 } }, onclose: vi.fn() } });
    try {
      await settle();
      await vi.advanceTimersByTimeAsync(10);
      await settle();
      const peek = view.container.querySelector<HTMLButtonElement>(".activity-peek")!;
      expect(peek.textContent).toContain("по чату");
      expect(peek.textContent).toContain(formatTime(now - 600));
      expect(peek.getAttribute("aria-label")).toContain("Приблизительная активность");
      peek.click();
      await settle();
      expect(view.container.querySelectorAll(".evidence-row")).toHaveLength(1);
      expect(view.container.querySelector(".evidence-row time")?.getAttribute("datetime")).toBe(new Date((now - 600) * 1000).toISOString());
      settings.streamerMode = true;
      await settle();
      expect(view.container.querySelector(".activity-peek, .presence-evidence")).toBeNull();
      settings.streamerMode = false;
      activateAccount("222");
      await view.rerender({ slot: "222" });
      await settle();
      expect(view.container.querySelector(".activity-peek, .presence-evidence")).toBeNull();
      activateAccount("111");
      await view.rerender({ slot: "111" });
      await settle();
      expect(view.container.querySelector(".activity-peek, .presence-evidence")).toBeNull();
    } finally { view.unmount(); clearLookerSlot(); settings.theLookerEnabled = current; settings.streamerMode = priorMask; vi.useRealTimers(); }
  });

  it("retains a coarse or hidden precision fence when the resident dialog disappears, without reviving the cached exact visit", async () => {
    vi.useFakeTimers();
    const now = Math.floor(Date.now() / 1000);
    const peer = makePeerInfo(7, []);
    stubCommand("peer_info", peer);
    stubCommand("contact_last_seen", { kind: "offline", at: now - 600 });
    stubCommand("user_approx_activity", null);
    const view = render(InfoPanel, { props: { peerId: 7, slot: "111", now, onclose: vi.fn() } });
    const text = () => view.container.querySelector(".profile-presence")?.textContent;
    try {
      await settle(); await vi.advanceTimersByTimeAsync(10); await settle();
      expect(text()).toContain("10 минут назад");
      expect(view.container.querySelector(".activity-peek")).not.toBeNull();
      for (const [kind, label] of [["recently", "был(а) недавно"], ["hidden", "был(а) давно"]] as const) {
        await view.rerender({ summary: { ...peer, presence: { kind, at: 0 } } });
        await settle();
        expect(text()).toContain(label);
        expect(view.container.querySelector(".activity-peek")).toBeNull();
        await view.rerender({ summary: undefined });
        await settle();
        expect(text()).toContain(label);
        expect(text()).not.toContain("10 минут назад");
        expect(view.container.querySelector(".activity-peek")).toBeNull();
      }
      // A fresh valid exact status restores normal precision.
      await view.rerender({ summary: { ...peer, presence: { kind: "offline", at: now - 180 } } });
      await settle();
      expect(text()).toContain("3 минуты назад");
      expect(view.container.querySelector(".activity-peek")).not.toBeNull();
    } finally { view.unmount(); vi.useRealTimers(); }
  });

  it("retains a coarse summary received before the delayed profile details when its dialog is evicted during loading", async () => {
    vi.useFakeTimers();
    const now = Math.floor(Date.now() / 1000);
    const peer = makePeerInfo(7, []);
    const details = deferredInvoke("peer_info");
    stubCommand("contact_last_seen", { kind: "offline", at: now - 600 });
    stubCommand("user_approx_activity", null);
    const view = render(InfoPanel, { props: { peerId: 7, slot: "111", now,
      summary: { ...peer, presence: { kind: "recently", at: 0 } }, onclose: vi.fn() } });
    try {
      await settle();
      await view.rerender({ summary: undefined }); await settle();
      details.resolve(peer);
      await settle(); await vi.advanceTimersByTimeAsync(10); await settle();
      expect(view.container.querySelector(".profile-presence")?.textContent).toContain("был(а) недавно");
      expect(view.container.querySelector(".activity-peek")).toBeNull();
    } finally { view.unmount(); vi.useRealTimers(); }
  });

  it("does not revive a stale exact cached visit when the same profile is masked and unmasked after dialog eviction", async () => {
    vi.useFakeTimers();
    const previousMask = settings.streamerMode;
    settings.streamerMode = false;
    const now = Math.floor(Date.now() / 1000);
    const peer = makePeerInfo(7, []);
    stubCommand("peer_info", peer);
    stubCommand("contact_last_seen", { kind: "offline", at: now - 600 });
    stubCommand("user_approx_activity", null);
    const view = render(InfoPanel, { props: { peerId: 7, slot: "111", now,
      summary: { ...peer, presence: { kind: "recently", at: 0 } }, onclose: vi.fn() } });
    try {
      await settle(); await vi.advanceTimersByTimeAsync(10); await settle();
      await view.rerender({ summary: undefined }); await settle();
      expect(view.container.querySelector(".profile-presence")?.textContent).toContain("был(а) недавно");
      settings.streamerMode = true;
      await settle();
      expect(view.container.querySelector(".profile-presence, .activity-peek")).toBeNull();
      settings.streamerMode = false;
      await settle(); await vi.advanceTimersByTimeAsync(10); await settle();
      expect(view.container.querySelector(".profile-presence")?.textContent).toContain("был(а) недавно");
      expect(view.container.querySelector(".activity-peek")).toBeNull();
    } finally { view.unmount(); settings.streamerMode = previousMask; vi.useRealTimers(); }
  });

  it("never retains an online expiry as online or an exact visit after the dialog disappears", async () => {
    vi.useFakeTimers();
    const now = Math.floor(Date.now() / 1000);
    const peer = makePeerInfo(7, []);
    stubCommand("peer_info", peer);
    stubCommand("contact_last_seen", { kind: "offline", at: now - 600 });
    stubCommand("user_approx_activity", null);
    const view = render(InfoPanel, { props: { peerId: 7, slot: "111", now,
      summary: { ...peer, presence: { kind: "online", at: now + 60 } }, onclose: vi.fn() } });
    try {
      await settle(); await vi.advanceTimersByTimeAsync(10); await settle();
      expect(view.container.querySelector(".hero.online")).not.toBeNull();
      await view.rerender({ summary: undefined }); await settle();
      expect(view.container.querySelector(".hero.online")).toBeNull();
      expect(view.container.querySelector(".profile-presence")?.textContent).toContain("был(а) недавно");
      expect(view.container.querySelector(".activity-peek")).toBeNull();
    } finally { view.unmount(); vi.useRealTimers(); }
  });

  it("clears a clock-skew unavailable presence fence once wall time catches up", async () => {
    vi.useFakeTimers();
    const base = 1_750_000_000;
    vi.setSystemTime(base * 1000);
    const slightlyAhead = base + 5;
    const peer = makePeerInfo(7, []);
    stubCommand("peer_info", peer);
    stubCommand("contact_last_seen", { kind: "offline", at: slightlyAhead });
    stubCommand("user_approx_activity", null);
    const view = render(InfoPanel, { props: { peerId: 7, slot: "111", now: base,
      summary: { ...peer, presence: { kind: "offline", at: slightlyAhead } }, onclose: vi.fn() } });
    try {
      await settle(); await vi.advanceTimersByTimeAsync(10); await settle();
      // Still ahead of wall clock -> fails closed.
      expect(view.container.querySelector(".profile-presence")?.textContent).toContain("Статус недоступен");

      // Advance wall clock and `now` past the skewed timestamp, then evict summary.
      vi.setSystemTime((slightlyAhead + 60) * 1000);
      await view.rerender({ now: slightlyAhead + 60 });
      await settle();
      expect(view.container.querySelector(".profile-presence")?.textContent).toContain("минуту назад");

      await view.rerender({ summary: undefined, now: slightlyAhead + 60 });
      await settle();
      expect(view.container.querySelector(".profile-presence")?.textContent).toContain("минуту назад");
    } finally { view.unmount(); vi.useRealTimers(); }
  });

  it("does not carry a previous peer's coarse precision fence into a different profile or account", async () => {
    vi.useFakeTimers();
    const now = Math.floor(Date.now() / 1000);
    const peer = makePeerInfo(7, []);
    stubCommand("peer_info", (args: unknown[]) => makePeerInfo((args[0] as { peerId: number }).peerId, []));
    stubCommand("contact_last_seen", { kind: "offline", at: now - 600 });
    stubCommand("user_approx_activity", null);
    const view = render(InfoPanel, { props: { peerId: 7, slot: "111", now,
      summary: { ...peer, presence: { kind: "hidden", at: 0 } }, onclose: vi.fn() } });
    try {
      await settle(); await vi.advanceTimersByTimeAsync(10); await settle();
      await view.rerender({ summary: undefined }); await settle();
      expect(view.container.querySelector(".profile-presence")?.textContent).toContain("был(а) давно");
      await view.rerender({ peerId: 8 }); await settle();
      await vi.advanceTimersByTimeAsync(10); await settle();
      expect(view.container.querySelector(".profile-presence")?.textContent).toContain("10 минут назад");
      activateAccount("222");
      await view.rerender({ slot: "222" }); await settle();
      expect(view.container.querySelector(".profile-presence, .activity-peek")).toBeNull();
      const other = render(InfoPanel, { props: { peerId: 7, slot: "222", now, onclose: vi.fn() } });
      try {
        await settle(); await vi.advanceTimersByTimeAsync(10); await settle();
        expect(other.container.querySelector(".profile-presence")?.textContent).toContain("10 минут назад");
      } finally { other.unmount(); }
    } finally { view.unmount(); vi.useRealTimers(); }
  });

  it("preserves cached approximate contact statuses when live presence is absent", async () => {
    vi.useFakeTimers();
    try {
      for (const [kind, expected] of [
        ["recently", "был(а) недавно"],
        ["week", "был(а) на этой неделе"],
        ["month", "был(а) в этом месяце"],
        ["hidden", "был(а) давно"],
      ] as const) {
        stubCommand("peer_info", makePeerInfo(7, []));
        stubCommand("contact_last_seen", { kind, at: 0 });
        const view = mountPanel(7);
        await settle();
        await vi.advanceTimersByTimeAsync(10);
        await settle();
        expect(view.container.querySelector(".profile-presence")?.textContent).toContain(expected);
        view.unmount();
      }
      // Cached "online" must never resurrect a stale online indicator.
      stubCommand("peer_info", makePeerInfo(7, []));
      stubCommand("contact_last_seen", { kind: "online", at: Math.floor(Date.now() / 1000) + 600 });
      const onlineView = mountPanel(7);
      await settle();
      await vi.advanceTimersByTimeAsync(10);
      await settle();
      expect(onlineView.container.querySelector(".profile-presence")?.textContent).toContain("Статус недоступен");
      expect(onlineView.container.querySelector(".hero.online")).toBeNull();
      onlineView.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("focuses the active Activity tab source button instead of a hidden gift filter", async () => {
    stubCommand("peer_info", makePeerInfo(7, [], {
      showcase: { music: null, giftCount: 4, channel: null, accent: null, darkAccent: null },
    }));
    const mkGift = (key: string) => ({
      key, title: key, number: null, artwork: null, animation: null, pattern: null,
      patternAnimation: null, patternColor: null, textColor: null, modelRarity: null,
      symbolRarity: null, backdropRarity: null, issued: null, supply: null, date: 0,
      pinned: false, model: null, symbol: null, backdrop: null, center: null,
      edge: null, sender: null, senderId: null, anonymous: false, stars: null, slug: null,
    });
    stubCommand("profile_gifts", {
      gifts: [mkGift("A"), mkGift("B"), mkGift("C"), mkGift("D")],
      nextOffset: null,
      total: 4,
    });
    stubCommand("profile_gift_collections", [{ id: 1, title: "День", count: 2, icon: null, animation: null }]);
    stubCommand("chat_activity", []);
    const { container } = mountPanel(7);
    await settle();

    // Expand gifts so hidden gift filter buttons with aria-pressed="true" exist inside .profile-details.
    const expandGifts = buttonContaining(container, "Все");
    expandGifts.click();
    await settle();
    const hiddenPressed = container.querySelector<HTMLButtonElement>('.profile-details [aria-pressed="true"]')!;
    expect(hiddenPressed).not.toBeNull();

    // Keyboard activation (detail === 0) of Activity must focus the visible Activity source button.
    const activityBtn = buttonContaining(container.querySelector("nav.library")!, "Активность");
    activityBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
    await settle();
    expect(document.activeElement).not.toBe(hiddenPressed);
    expect(document.activeElement).toBe(container.querySelector('.content.activity-scroll .activity .sources button[aria-pressed="true"]'));
  });

  it("does not lose an in-flight activity refresh on mute toggle, prevents stale overwrite, and survives clearLookerSlot", async () => {
    vi.useFakeTimers();
    const at = Math.floor(Date.now() / 1000);
    vi.setSystemTime(at * 1000);
    const pendingCalls: Array<{ resolve: (v: unknown) => void }> = [];
    stubCommand("peer_info", makePeerInfo(7, []));
    stubCommand("set_muted", undefined);
    stubCommand("user_approx_activity", () => new Promise((resolve) => {
      pendingCalls.push({ resolve });
    }));
    const { container, getByRole, unmount } = mountPanel(7);
    try {
      await settle();
      vi.advanceTimersByTime(10);
      await settle();
      expect(pendingCalls).toHaveLength(1); // initial loadSeen call

      // Signals arriving during the initial request coalesce behind it.
      for (let i = 0; i < 10; i++) {
        notifyPeerActivitySignal("111", 7);
        await settle();
        vi.advanceTimersByTime(200);
        await settle();
      }
      expect(pendingCalls).toHaveLength(1);

      getByRole("switch", { name: "Уведомления" }).click();
      await settle();
      pendingCalls[0].resolve({ at: at - 600, source: "dm", chatTitle: null });
      await settle();
      // One pending refresh becomes eligible; unrelated traffic cannot
      // postpone its fixed deadline or invalidate the in-flight response.
      for (let i = 0; i < 4; i++) {
        notifyPeerActivitySignal("111", 8);
        await settle();
        vi.advanceTimersByTime(50);
        await settle();
      }
      expect(pendingCalls).toHaveLength(2);
      notifyPeerActivitySignal("222", 99);
      await settle();
      pendingCalls[1].resolve({ at: at - 5, source: "read", chatTitle: null });
      await settle();

      container.querySelector<HTMLButtonElement>(".activity-peek")!.click();
      await settle();
      expect(container.querySelector(".evidence-row time")?.getAttribute("datetime")).toBe(new Date((at - 5) * 1000).toISOString());

      // Clearing the slot mid-session must NOT suppress the next refresh signal.
      clearLookerSlot("111");
      await settle();
      notifyPeerActivitySignal("111", 7);
      await settle();
      vi.advanceTimersByTime(200);
      await settle();
      expect(pendingCalls).toHaveLength(3);
      pendingCalls[2].resolve({ at: at - 1, source: "dm", chatTitle: null });
      await settle();
      expect(container.querySelector(".evidence-row time")?.getAttribute("datetime")).toBe(new Date((at - 1) * 1000).toISOString());
    } finally {
      unmount();
      clearLookerSlot();
      vi.useRealTimers();
    }
  });

  it("refreshes during continuous matching activity without waiting for the burst to finish", async () => {
    vi.useFakeTimers();
    stubCommand("peer_info", makePeerInfo(7, []));
    stubCommand("user_approx_activity", null);
    const view = mountPanel(7);
    try {
      await settle();
      vi.advanceTimersByTime(10); await settle();
      expect(callsOf("user_approx_activity")).toHaveLength(1);
      for (let i = 0; i < 10; i++) {
        notifyPeerActivitySignal("111", 7);
        await settle();
        vi.advanceTimersByTime(100); await settle();
      }
      expect(callsOf("user_approx_activity").length).toBeGreaterThan(1);
      expect(callsOf("user_approx_activity").length).toBeLessThan(9);
      expect(callsOf("user_approx_activity")[0]?.args[0]).toMatchObject({ actionableOnly: true });
    } finally { view.unmount(); clearLookerSlot(); vi.useRealTimers(); }
  });

  it("opens details only after a deliberate hold and cancels a short press", async () => {
    const enabled = settings.theLookerEnabled;
    settings.theLookerEnabled = true;
    const at = Math.floor(Date.now() / 1000) - 90;
    stubCommand("peer_info", makePeerInfo(7, []));
    recordLookerEvent("111", 7, { peerId: 7, chatTitle: "Alice", direct: true, action: "typing", at: at * 1000 });
    vi.useFakeTimers();
    try {
      const { container } = mountPanel(7);
      await settle();
      const button = container.querySelector<HTMLButtonElement>(".activity-peek")!;
      button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));
      await vi.advanceTimersByTimeAsync(200);
      button.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
      expect(button.getAttribute("aria-expanded")).toBe("false");
      button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 3 }));
      button.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, pointerId: 3 }));
      await vi.advanceTimersByTimeAsync(600);
      expect(button.getAttribute("aria-expanded")).toBe("false");

      button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 4, clientX: 20, clientY: 20 }));
      button.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 4, clientX: 20, clientY: 40 }));
      await vi.advanceTimersByTimeAsync(600);
      expect(button.getAttribute("aria-expanded")).toBe("false");

      button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 5, clientX: 20, clientY: 20 }));
      button.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 5, clientX: 25, clientY: 24 }));
      await vi.advanceTimersByTimeAsync(480);
      button.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 5 }));
      expect(button.getAttribute("aria-expanded")).toBe("true");
      button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      expect(button.getAttribute("aria-expanded")).toBe("true");

      button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 2 }));
      await vi.advanceTimersByTimeAsync(480);
      button.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 2 }));
      button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      expect(button.getAttribute("aria-expanded")).toBe("false");
      expect(container.querySelector(".presence-evidence")).toBeNull();
      // Keyboard/assistive activation remains available after a long press.
      button.click();
      await settle();
      expect(button.getAttribute("aria-expanded")).toBe("true");
      expect(container.querySelector(".presence-evidence")?.textContent).toContain("Набор текста");
    } finally {
      vi.useRealTimers();
      settings.theLookerEnabled = enabled;
      clearLookerSlot("111");
    }
  });

  it("cancels a pending hold when the displayed profile changes", async () => {
    vi.useFakeTimers();
    const enabled = settings.theLookerEnabled;
    settings.theLookerEnabled = true;
    const at = Date.now() - 30_000;
    for (const id of [7, 8]) {
      recordLookerEvent("111", id, { peerId: id, chatTitle: `Peer ${id}`, direct: true, action: "typing", at });
    }
    stubCommand("peer_info", (args: unknown[]) => makePeerInfo((args[0] as { peerId: number }).peerId, []));
    try {
      const view = mountPanel(7);
      await settle();
      view.container.querySelector<HTMLButtonElement>(".activity-peek")!.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }),
      );
      await vi.advanceTimersByTimeAsync(200);
      await view.rerender({ peerId: 8 });
      await settle();
      await vi.advanceTimersByTimeAsync(600);
      expect(view.container.querySelector(".hero h2")?.textContent).toBe("Peer 8");
      expect(view.container.querySelector(".activity-peek")?.getAttribute("aria-expanded")).toBe("false");
      expect(view.container.querySelector(".presence-evidence")).toBeNull();
    } finally {
      vi.useRealTimers();
      settings.theLookerEnabled = enabled;
      clearLookerSlot("111");
    }
  });

  it("removes the online avatar dot on expiry without inventing a visit", async () => {
    const peer = makePeerInfo(7, []);
    const at = Math.floor(Date.now() / 1000) + 60;
    const summary = { ...peer, presence: { kind: "online" as const, at } };
    stubCommand("peer_info", peer);
    const view = mountPanel(7, { summary });
    await settle();
    expect(view.container.querySelector(".hero.online .hero-avatar-bloom")).toBeTruthy();
    expect(view.container.querySelector(".hero p.online")?.textContent).toContain("Сейчас в сети");
    await view.rerender({ now: at + 1 });
    await settle();
    expect(view.container.querySelector(".hero.online")).toBeNull();
    expect(view.container.querySelector(".activity-peek")).toBeNull();
  });

  it("moves a chat profile through the pin control without replacing its mounted panel", async () => {
    stubCommand("peer_info", makePeerInfo(7, []));
    const onpinchange = vi.fn();
    const view = mountPanel(7, { canpin: true, onpinchange });
    await settle();
    const panel = view.container.querySelector(".panel");
    const pin = view.getByRole("button", { name: "Закрепить профиль" });
    pin.click();
    await settle();
    expect(onpinchange).toHaveBeenCalledExactlyOnceWith(true);
    expect(view.container.querySelector(".panel")).toBe(panel);
    await view.rerender({ docked: true });
    expect(view.getByRole("button", { name: "Развернуть профиль" }).getAttribute("aria-pressed")).toBe("true");
    view.getByRole("button", { name: "Развернуть профиль" }).click();
    await settle();
    expect(onpinchange).toHaveBeenLastCalledWith(false);
    expect(view.container.querySelector(".panel")).toBe(panel);
  });

  it("keeps the own profile separate from pin mode", async () => {
    stubCommand("peer_info", makePeerInfo(7, []));
    const onpinchange = vi.fn();
    const view = render(InfoPanel, { props: {
      peerId: 7, slot: "111", profile: true, canpin: true, onpinchange, onclose: vi.fn(),
    } });
    onTestCleanup(view.unmount);
    await settle();
    expect(view.queryByRole("button", { name: "Закрепить профиль" })).toBeNull();
    expect(onpinchange).not.toHaveBeenCalled();
  });

  it("opens a private chat directly from an ordinary profile without requiring gift navigation", async () => {
    stubCommand("peer_info", makePeerInfo(7, [], { title: "Алиса", photoId: "photo-7" }));
    const onopenchat = vi.fn();
    const view = mountPanel(7, { onopenchat });
    await settle();
    view.getByRole("button", { name: /^Написать$/ }).click();
    expect(onopenchat).toHaveBeenCalledExactlyOnceWith({ id: 7, title: "Алиса", photoId: "photo-7", kind: undefined });
  });

  it.each([
    { label: "ornamental frames", source: "꧁Имя꧂", display: "꧁Имя꧂", initial: "И" },
    { label: "Egyptian hieroglyphs", source: "𓂀𓆣", display: "𓂀𓆣", initial: "𓂀" },
    { label: "right-to-left text", source: "مرحبا بالعالم", display: "مرحبا بالعالم", initial: "م" },
    { label: "ZWJ emoji", source: "👨‍👩‍👧‍👦 Family", display: "👨‍👩‍👧‍👦 Family", initial: "👨‍👩‍👧‍👦" },
    { label: "combining mark", source: "e\u0301lodie", display: "e\u0301lodie", initial: "E\u0301" },
    { label: "empty name", source: "", display: "Без названия", initial: "Б" },
  ])("preserves $label in the profile title and avatar initials", async ({ source, display, initial }) => {
    const previousStreamerMode = settings.streamerMode;
    settings.streamerMode = false;
    try {
      stubCommand("peer_info", makePeerInfo(7, [], { title: source }));
      const view = mountPanel();
      await settle();

      const heading = view.container.querySelector<HTMLHeadingElement>(".hero h2");
      expect(heading?.textContent).toBe(display);
      expect(heading?.getAttribute("dir")).toBe("auto");
      expect(view.container.querySelector(".hero-avatar-bloom .avatar")?.textContent?.trim()).toBe(initial);
    } finally {
      settings.streamerMode = previousStreamerMode;
    }
  });

  it("hides the profile title and avatar when streamer mode is enabled after loading", async () => {
    const previousStreamerMode = settings.streamerMode;
    settings.streamerMode = false;
    const privateName = "Именной профиль";
    try {
      stubCommand("peer_info", makePeerInfo(7, [], { title: privateName }));
      const view = mountPanel();
      await settle();
      expect(view.container.querySelector(".hero h2")?.textContent).toBe(privateName);

      settings.streamerMode = true;
      await settle();
      expect(view.container.textContent).toContain("Профиль скрыт в режиме стримера");
      expect(view.container.textContent).not.toContain(privateName);
      expect(view.container.querySelector(".hero h2")).toBeNull();
      expect(view.container.querySelector(".hero-avatar-bloom")).toBeNull();
    } finally {
      settings.streamerMode = previousStreamerMode;
    }
  });

  it("does not offer to message the own profile", async () => {
    stubCommand("peer_info", makePeerInfo(7, []));
    const view = render(InfoPanel, { props: { peerId: 7, slot: "111", profile: true, onclose: vi.fn(), onopenchat: vi.fn() } });
    onTestCleanup(view.unmount);
    await settle();
    expect(view.queryByRole("button", { name: /^Написать$/ })).toBeNull();
  });

  it("retries unavailable category counts without reloading the profile or any attachments", async () => {
    stubCommand("peer_info", makePeerInfo(7, [], { mediaUnavailable: true }));
    const first = deferredInvoke("peer_media_counts");
    const { container } = mountPanel();
    await settle();
    const retry = buttonContaining(container, "Повторить загрузку разделов");
    retry.focus(); retry.click(); retry.click();
    await settle();
    expect(callsOf("peer_media_counts")).toHaveLength(1);
    first.reject(new Error("offline"));
    await settle();
    expect(retry.getAttribute("aria-disabled")).toBe("false");
    stubCommand("peer_media_counts", [{ kind: "gif", count: 2 }]);
    retry.click(); await settle();
    expect(container.querySelector(".count-failure")).toBeNull();
    expect(container.querySelector('[aria-label="GIF · 2"]')).toBeTruthy();
    expect(callsOf("peer_media_counts")[1].args[0]).toEqual({ peerId: 7, slot: "111" });
    expect(callsOf("peer_info")).toHaveLength(1);
    expect(callsOf("shared_media")).toHaveLength(0);
    stubCommand("shared_media", []);
    buttonContaining(container, "GIF").click(); await settle();
    expect(callsOf("shared_media")[0].args[0]).toMatchObject({ kind: "gif", peerId: 7 });
  });

  it("does not apply an old counter retry to a different profile or mark zero as unknown", async () => {
    stubCommand("peer_info", makePeerInfo(7, [], { mediaUnavailable: true }));
    const pending = deferredInvoke("peer_media_counts");
    const view = mountPanel();
    await settle(); buttonContaining(view.container, "Повторить загрузку разделов").click(); await settle();
    stubCommand("peer_info", makePeerInfo(8, []));
    await view.rerender({ peerId: 8 }); await settle();
    pending.resolve([{ kind: "gif", count: 8 }]); await settle();
    expect(view.container.querySelector(".count-failure")).toBeNull();
    expect(view.container.querySelector('[aria-label="GIF · 8"]')).toBeNull();
    expect(callsOf("shared_media")).toHaveLength(0);
  });

  it("labels each nonempty category and keeps precise counts available without loading attachments", async () => {
    stubCommand("peer_info", makePeerInfo(7, [
      { kind: "media", count: 1014 }, { kind: "gif", count: 4 },
      { kind: "link", count: 0 }, { kind: "voice", count: 37_120 }, { kind: "audio", count: 1_200_000 },
    ]));
    const { container } = mountPanel();
    await settle();
    const nav = container.querySelector("nav.library")!;
    const tabs = [...nav.querySelectorAll('[role="tab"]')];
    expect([...nav.querySelectorAll(".section-name")].map(el => el.textContent)).toEqual([
      "Профиль", "Активность", "Медиа", "GIF", "Голосовые и кружки", "Музыка", "Уведомления",
    ]);
    expect(tabs.map(t => t.querySelector(".count")?.textContent)).toEqual([formatCount(1014), "4", "37К", "1М"]);
    expect(tabs[2].getAttribute("aria-label")).toBe("Голосовые и кружки · " + formatCount(37_120));
    expect(tabs[3].getAttribute("title")).toBe("Музыка · " + formatCount(1_200_000));
    expect(callsOf("shared_media")).toHaveLength(0);
  });

  it("places actions before the attachment list and keeps notifications independent from media", async () => {
    stubCommand("peer_info", makePeerInfo(7, [
      { kind: "media", count: 1 }, { kind: "file", count: 2 }, { kind: "link", count: 3 },
      { kind: "voice", count: 4 }, { kind: "audio", count: 5 },
    ]));
    const pending = deferredInvoke<void>("set_muted");
    const onmuted = vi.fn();
    const { container, getByRole } = mountPanel(7, { onopenchat: vi.fn(), onmuted });
    await settle();
    const sections = [...container.querySelectorAll(".sections, .hero, .actions, .attachments, .profile-details")];
    expect(sections.map(el => el.classList[0])).toEqual(["sections", "hero", "actions", "attachments", "profile-details"]);
    const tiles = [...container.querySelectorAll(".tab-strip button")];
    expect(tiles.map(el => el.getAttribute("role"))).toEqual(["tab", "tab", "tab", "tab", "tab", "switch"]);
    const toggle = getByRole("switch", { name: "Уведомления" });
    expect(tiles[5]).toBe(toggle);
    expect(toggle.closest('[role="tablist"]')).toBeNull();
    toggle.click();
    await settle();
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(toggle.getAttribute("aria-busy")).toBe("true");
    expect(toggle.getAttribute("aria-disabled")).toBe("true");
    expect(toggle.querySelector(".notification-state")?.textContent).toBe("Ждите");
    pending.resolve(undefined);
    await settle();
    expect(onmuted).toHaveBeenCalledWith(true);
    expect(toggle.getAttribute("aria-busy")).toBe("false");
    toggle.click();
    await settle();
    expect(onmuted).toHaveBeenLastCalledWith(false);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(callsOf("shared_media")).toHaveLength(0);
  });

  it("shows the delete action in the regular profile actions without opening the media viewer", async () => {
    stubCommand("peer_info", makePeerInfo(7, []));
    const ondeletechat = vi.fn();
    const { container } = mountPanel(7, { ondeletechat });
    await settle();
    const action = container.querySelector<HTMLButtonElement>(".profile-details .delete-chat-action");
    expect(action?.textContent).toContain("Удалить чат");
    expect(container.querySelector(".viewer")).toBeNull();
    action?.click();
    expect(ondeletechat).toHaveBeenCalledOnce();
  });

  it("shows every narrow attachment tab and loads only the selected section", async () => {
    stubCommand("peer_info", makePeerInfo(7, [{ kind: "voice", count: 2 }, { kind: "audio", count: 4 }]));
    stubCommand("shared_media", []);
    const { container } = mountPanel(7, { docked: true });
    await settle();
    const choices = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(choices.map(choice => choice.getAttribute("aria-label"))).toEqual(["Голосовые и кружки · 2", "Музыка · 4"]);
    expect(container.querySelector(".attachments-toggle")).toBeNull();
    expect(callsOf("shared_media")).toHaveLength(0);

    choices[1].click();
    await settle();
    expect(choices[1].getAttribute("aria-selected")).toBe("true");
    expect(callsOf("shared_media")).toHaveLength(1);
  });

  it("keeps keyboard focus on the selected attachment when its layout changes", async () => {
    stubCommand("peer_info", makePeerInfo(7, [{ kind: "media", count: 2 }, { kind: "file", count: 4 }]));
    stubCommand("shared_media", []);
    const { container } = mountPanel(7, { docked: true });
    await settle();
    const library = container.querySelector<HTMLElement>("nav.library")!;
    const host = library.parentElement!;
    let width = 560;
    host.getBoundingClientRect = () => ({ width, height: 600, x: 0, y: 0, top: 0, left: 0, right: width, bottom: 600, toJSON: () => ({}) });
    const files = container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1];
    const home = container.querySelector<HTMLButtonElement>(".profile-home")!;
    const resize = async (nextWidth: number) => {
      width = nextWidth;
      window.dispatchEvent(new Event("resize"));
      await settle();
    };
    await resize(width);
    expect(container.querySelector('[role="tablist"]')?.getAttribute("aria-orientation")).toBe("horizontal");

    files.focus();
    files.click();
    await settle();
    await resize(340);
    expect(container.querySelector('[role="tablist"]')?.getAttribute("aria-orientation")).toBe("horizontal");
    expect(document.activeElement).toBe(files);
    await resize(560);
    expect(container.querySelector('[role="tablist"]')?.getAttribute("aria-orientation")).toBe("horizontal");
    expect(document.activeElement).toBe(files);
    expect(files.getAttribute("aria-selected")).toBe("true");
    home.focus();
    await resize(340);
    expect(document.activeElement).toBe(home);
    expect(callsOf("shared_media")).toHaveLength(1);
  });

  it("restores scroll independently and returns to the beginning on another click, without reloading", async () => {
    stubCommand("peer_info", makePeerInfo(7, [{ kind: "file", count: 5 }, { kind: "link", count: 4 }]));
    stubCommand("shared_media", []);
    const { container } = mountPanel();
    await settle();
    const [files, links] = container.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    const panel = () => container.querySelector<HTMLElement>('[role="tabpanel"]')!;
    files.click();
    await settle();
    panel().scrollTop = 132;
    links.click();
    await settle();
    expect(panel().scrollTop).toBe(0);
    panel().scrollTop = 72;
    files.click();
    await settle();
    expect(panel().scrollTop).toBe(132);
    const previous = document.documentElement.dataset.reducedMotion;
    try {
      document.documentElement.dataset.reducedMotion = "true";
      files.click();
      await settle();
      expect(panel().scrollTop).toBe(0);
    } finally {
      if (previous === undefined) delete document.documentElement.dataset.reducedMotion;
      else document.documentElement.dataset.reducedMotion = previous;
    }
    links.click();
    await settle();
    expect(panel().scrollTop).toBe(72);
    expect(callsOf("shared_media")).toHaveLength(2);
  });

  it("restores the 50th media row with one mounted grid and retains the manual panel width", async () => {
    stubCommand("peer_info", makePeerInfo(7, [{ kind: "media", count: 153 }, { kind: "file", count: 1 }]));
    stubCommand("shared_media", (args: unknown[]) => (args[0] as { kind: string }).kind === "media"
      ? Array.from({ length: 153 }, (_, index) => makeMessage(200 - index, { kind: "photo", peerId: 7 }))
      : [makeMessage(1, { kind: "file", fileName: "file.txt" })]);
    const { container } = mountPanel(7, { docked: true });
    await settle();
    const panel = container.querySelector<HTMLElement>(".panel")!;
    panel.style.width = "380px";
    const [media, files] = container.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    media.click();
    await settle();
    expect(container.querySelectorAll(".grid .cell")).toHaveLength(153);
    // jsdom has no layout: model 3 columns with a 100px row pitch.
    const row50 = 49 * 100;
    container.querySelector<HTMLElement>('[role="tabpanel"]')!.scrollTop = row50;
    files.click();
    await settle();
    expect(container.querySelectorAll(".grid")).toHaveLength(0);
    media.click();
    await settle();
    expect(container.querySelectorAll(".grid")).toHaveLength(1);
    expect(container.querySelector<HTMLElement>('[role="tabpanel"]')!.scrollTop).toBe(row50);
    expect(panel.style.width).toBe("380px");
    expect(callsOf("shared_media")).toHaveLength(2);
  });

  it("shows a loading skeleton and discards media arriving after a peer switch", async () => {
    stubCommand("peer_info", (args: unknown[]) => makePeerInfo((args[0] as { peerId: number }).peerId, [{ kind: "media", count: 1 }]));
    const pending = deferredInvoke("shared_media");
    const view = mountPanel();
    await settle();
    view.container.querySelector<HTMLButtonElement>('[role="tab"]')!.click();
    await settle();
    expect(view.container.querySelectorAll(".grid-skeleton span")).toHaveLength(9);
    expect(view.container.querySelector('[role="tabpanel"]')?.getAttribute("aria-busy")).toBe("true");
    await view.rerender({ peerId: 8 });
    await settle();
    pending.resolve([makeMessage(10, { peerId: 7, kind: "photo" })]);
    await settle();
    expect(view.container.querySelector(".hero h2")?.textContent).toBe("Peer 8");
    expect(view.container.querySelectorAll(".grid .cell")).toHaveLength(0);
    expect(view.container.querySelector(".attachment-skeleton")).toBeNull();
  });

  it("distinguishes voice notes sent on the same day by their local time", async () => {
    const start = new Date(2026, 1, 14, 12, 5).valueOf() / 1000;
    stubCommand("peer_info", makePeerInfo(7, [{ kind: "voice", count: 2 }]));
    stubCommand("shared_media", [makeMessage(11, { kind: "voice", date: start + 3600 }), makeMessage(10, { kind: "voice", date: start })]);
    const { container } = mountPanel();
    await settle();
    container.querySelector<HTMLButtonElement>('[role="tab"]')!.click();
    await settle();
    const titles = [...container.querySelectorAll(".sound .name")].map(el => el.textContent);
    expect(titles).toEqual(["14.02.2026 · " + formatTime(start + 3600), "14.02.2026 · " + formatTime(start)]);
  });

  it("keeps local activity in place while the Telegram profile loads", async () => {
    const request = deferredInvoke("peer_info");
    stubCommand("chat_activity", [{ date: localToday(), count: 34, messageId: 902, topicId: 83 }]);
    const onopenchat = vi.fn();
    const summary = makePeerInfo(-87, [], { kind: "group", title: "Из списка" });
    const { container } = mountPanel(-87, { summary, onopenchat });
    await settle();
    expect(container.querySelector(".hero h2")?.textContent).toBe("Из списка");
    expect(container.querySelector(".preview-lines")).toBeTruthy();
    expect(callsOf("chat_activity")).toHaveLength(0);
    container.querySelector<HTMLButtonElement>(".profile-activity")!.click();
    await settle();
    const jump = container.querySelector<HTMLButtonElement>(".jump")!;
    jump.click();
    expect(onopenchat).toHaveBeenCalledWith(expect.objectContaining({ id: -87, title: "Из списка", messageId: 902, topicId: 83 }));
    request.resolve({ ...summary, title: "Обновлено" });
    await settle();
    expect(callsOf("chat_activity")).toHaveLength(1);
    expect(container.querySelector(".jump")).toBe(jump);
    expect(container.querySelector(".hero h2")?.textContent).toBe("Обновлено");
    expect(container.querySelector(".preview-lines")).toBeNull();
    activateAccount("222");
    jump.click();
    expect(onopenchat).toHaveBeenCalledTimes(1);
  });

  it("keeps a channel calendar available offline and retries only on demand", async () => {
    const request = deferredInvoke("peer_info");
    const summary = makePeerInfo(-91, [], { kind: "channel", title: "Канал" });
    stubCommand("chat_activity", []);
    const { container } = mountPanel(-91, { summary });
    await settle();
    request.reject(new Error("offline"));
    await settle();
    expect(container.querySelector(".hero h2")?.textContent).toBe("Канал");
    container.querySelector<HTMLButtonElement>(".profile-activity")!.click();
    await settle();
    expect(container.querySelector(".activity .blank")).toBeTruthy();
    expect(callsOf("peer_info")).toHaveLength(1);
    container.querySelector<HTMLButtonElement>(".profile-home")!.click();
    await settle();
    stubCommand("peer_info", { ...summary, title: "Канал снова в сети" });
    buttonContaining(container, "Повторить").click();
    await settle();
    expect(container.querySelector(".hero h2")?.textContent).toBe("Канал снова в сети");
    expect(container.querySelector(".error")).toBeNull();
  });

  it("never substitutes another chat's profile or exposes its actions", async () => {
    stubCommand("peer_info", makePeerInfo(-8));
    const { container } = mountPanel(-9, { summary: makePeerInfo(-8) });
    await settle();
    expect(container.textContent).not.toContain("Peer -8");
    expect(container.querySelector(".profile-activity")).toBeNull();
    expect(container.querySelector(".retry")).toBeTruthy();
  });

  it.each(["group", "channel"] as const)("opens %s activity on demand without any shared media", async kind => {
    stubCommand("peer_info", makePeerInfo(-93, [], { kind }));
    stubCommand("chat_activity", [{ date: localToday(), count: 9, messageId: 232 }]);
    const onopenchat = vi.fn();
    const { container } = mountPanel(-93, { onopenchat, docked: true });
    await settle();
    expect(callsOf("chat_activity")).toHaveLength(0);
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    expect(container.querySelector(".library.standalone")).toBeTruthy();
    expect(container.querySelector(".attachments-toggle")).toBeNull();
    container.querySelector<HTMLButtonElement>(".profile-activity")!.click();
    await settle();
    expect(document.activeElement).toBe(container.querySelector(".sources button"));
    expect(callsOf("chat_activity")[0].args[0]).toEqual({
      slot: "111", peerId: -93,
      ...(kind === "channel" ? { filters: { channelAds: true, keywords: "", presetIds: [], customRules: [] } } : {}),
    });
    expect(callsOf("public_activity")).toHaveLength(0);
    container.querySelector<HTMLButtonElement>(".jump")!.click();
    expect(onopenchat).toHaveBeenCalledWith(expect.objectContaining({ id: -93, kind, messageId: 232 }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await settle();
    expect(container.querySelector(".activity")).toBeNull();
    expect(document.activeElement).toBe(container.querySelector(".profile-home"));
  });

  it("keeps the viewer source bound to the selected chat and accepts backdrop clicks", async () => {
    stubCommand("peer_info", makePeerInfo(-7, [{ kind: "media", count: 1 }], { kind: "group" }));
    stubCommand("shared_media", [makeMessage(31, { peerId: -7, topicId: 24, kind: "photo", imageW: 320, imageH: 320 })]);
    stubCommand("message_file", "C:/fake/picture.jpg");
    const onopenchat = vi.fn();
    const { container } = mountPanel(-7, { onopenchat });
    await settle();
    buttonContaining(container, "Медиа").click();
    await settle();
    const picture = container.querySelector<HTMLButtonElement>("button.image")!;
    picture.click();
    await settle();
    container.querySelector<HTMLButtonElement>(".viewer-backdrop")!.click();
    await settle();
    expect(container.querySelector(".viewer:not(.closing)")).toBeNull();
    expect(onopenchat).not.toHaveBeenCalled();
    picture.click();
    await settle();
    container.querySelector<HTMLButtonElement>(".viewer-source")!.click();
    expect(onopenchat).toHaveBeenCalledWith(expect.objectContaining({ id: -7, kind: "group", messageId: 31, topicId: 24 }));
  });

  it("pauses automatic paging at a batch boundary and lets the user continue", async () => {
    const observer = globalThis.IntersectionObserver;
    let intersect: (() => void) | undefined;
    globalThis.IntersectionObserver = class extends observer {
      constructor(private callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        super(callback, options);
      }
      override observe(element: Element) {
        if (element.classList.contains("sentinel")) {
          intersect = () => this.callback([{ isIntersecting: true, target: element } as IntersectionObserverEntry], this);
        }
      }
    };
    onTestCleanup(() => { globalThis.IntersectionObserver = observer; });
    stubCommand("peer_info", makePeerInfo(7, [{ kind: "file", count: 130 }]));
    stubCommand("shared_media", ([a]: unknown[]) => {
      const before = (a as { beforeId?: number }).beforeId ?? 131;
      return Array.from({ length: Math.min(60, before - 1) }, (_, i) =>
        makeMessage(before - 1 - i, { peerId: 7, kind: "file", fileName: String(before - 1 - i) + ".txt" }));
    });
    const { container } = mountPanel();
    await settle();
    buttonContaining(container, "Файлы").click();
    await settle();
    expect(container.querySelectorAll("button.file")).toHaveLength(60);
    intersect!();
    await settle();
    expect(container.querySelectorAll("button.file")).toHaveLength(120);
    expect(container.querySelector(".sentinel")).toBeNull();
    expect(callsOf("shared_media")).toHaveLength(2);
    buttonContaining(container, "Показать ещё").click();
    await settle();
    expect(container.querySelectorAll("button.file")).toHaveLength(130);
  });
});

describe("InfoPanel discussion and technical details", () => {
  const channelId = -1000000000123;
  const linkedDiscussion = { id: -1000000000456, title: "Discussion group", photoId: "987" };

  it("opens the linked group with its group identity and preserves the notification action", async () => {
    stubCommand("peer_info", makePeerInfo(channelId, [], { kind: "channel", linkedDiscussion }));
    const onopenchat = vi.fn();
    const view = mountPanel(channelId, { onopenchat });
    await settle();

    buttonContaining(view.container, "Обсуждение").click();

    expect(onopenchat).toHaveBeenCalledWith({ ...linkedDiscussion, kind: "group" });
    expect(buttonContaining(view.container, "Уведомления").disabled).toBe(false);
    expect(callsOf("set_muted")).toHaveLength(0);
    expect(callsOf("get_discussion_message")).toHaveLength(0);
  });

  it("ignores the linked-group button after its account is invalidated", async () => {
    stubCommand("peer_info", makePeerInfo(channelId, [], { kind: "channel", linkedDiscussion }));
    const onopenchat = vi.fn();
    const view = mountPanel(channelId, { onopenchat });
    await settle();

    activateAccount("");
    buttonContaining(view.container, "Обсуждение").click();

    expect(onopenchat).not.toHaveBeenCalled();
  });

  it("hides the discussion action when the channel has no reachable linked group", async () => {
    stubCommand("peer_info", makePeerInfo(channelId, [], { kind: "channel" }));
    const view = mountPanel(channelId, { onopenchat: vi.fn() });
    await settle();

    expect(view.queryByRole("button", { name: "Обсуждение" })).toBeNull();
  });

  it("shows technical profile JSON and only copies the allowed profile fields", async () => {
    stubCommand("peer_info", makePeerInfo(channelId, [], {
      kind: "channel",
      phone: "1234567890",
      inviteLink: "https://t.me/+private-token",
      username: "example",
      members: 89,
      linkedDiscussion,
      technical: { rawId: "123", peerType: "channel", flags: ["verified", "broadcast"] },
    }));
    const copy = vi.fn(async (_value: string) => {});
    const clipboard = vi.spyOn(navigator, "clipboard", "get").mockReturnValue({ writeText: copy } as unknown as Clipboard);
    try {
      const view = mountPanel(channelId);
      await settle();
      const disclosure = view.getByText("Технические данные");
      disclosure.click();
      await settle();
      const preview = view.container.querySelector("pre")?.textContent;
      expect(preview).toBeTruthy();
      buttonContaining(view.container, "Копировать JSON").click();
      await settle();

      expect(copy).toHaveBeenCalledWith(preview);
      expect(JSON.parse(preview!)).toMatchObject({
        id: { raw: "123", botApi: "-1000000000123", type: "channel" },
        kind: "channel",
        username: "example",
        members: 89,
        flags: expect.arrayContaining(["verified", "broadcast"]),
        linkedDiscussion: { id: "-1000000000456", title: "Discussion group" },
      });
      expect(preview).not.toContain("1234567890");
      expect(preview).not.toContain("private-token");
    } finally {
      clipboard.mockRestore();
    }
  });
});

describe("InfoPanel group participants", () => {
  const first = { id: 8, firstName: "Rita", lastName: "", username: null, isBot: false, isSelf: false };
  const group = makePeerInfo(-7, [], { kind: "group", members: 800 });

  it("preserves synthetic Unicode in a rendered participant name", async () => {
    const participant = { ...first, firstName: "꧁Имя꧂", lastName: "𓂀𓆣" };
    stubCommand("peer_info", group);
    stubCommand("group_members", [participant]);
    const view = mountPanel(-7);
    await settle();
    buttonContaining(view.container, "Участники").click();
    await settle();

    expect(view.container.querySelector(".member-name")?.textContent).toBe("꧁Имя꧂ 𓂀𓆣");
    expect(view.container.querySelector(".member-name")?.getAttribute("title")).toBe("꧁Имя꧂ 𓂀𓆣");
  });

  it("keeps an empty participant result until explicit refresh", async () => {
    stubCommand("peer_info", group);
    stubCommand("group_members", []);
    const view = mountPanel(-7);
    await settle();
    const toggle = buttonContaining(view.container, "Участники");
    for (let i = 0; i < 3; i++) {
      toggle.click();
      await settle();
    }
    expect(callsOf("group_members")).toHaveLength(1);
    buttonContaining(view.container, "Обновить список").click();
    await settle();
    expect(callsOf("group_members")).toHaveLength(2);
  });

  it("allows explicit refresh when only some participants are returned", async () => {
    stubCommand("peer_info", group);
    const start = deferredInvoke("group_members");
    const more = deferredInvoke("group_members");
    const view = mountPanel(-7);
    await settle();
    const toggle = buttonContaining(view.container, "Участники");
    toggle.click();
    await settle();
    expect(callsOf("group_members")[0].args[0]).toMatchObject({
      slot: "111", peerId: -7, limit: 200, verifiedOnly: false,
    });
    start.resolve([first]);
    await settle();
    expect(view.container.querySelectorAll(".member-row-btn")).toHaveLength(1);
    toggle.click();
    await settle();
    toggle.click();
    await settle();
    expect(callsOf("group_members")).toHaveLength(1);
    buttonContaining(view.container, "Обновить список").click();
    await settle();
    more.resolve([first, { ...first, id: 9, firstName: "Ada" }]);
    await settle();
    expect(view.container.querySelectorAll(".member-row-btn")).toHaveLength(2);
  });

  it("does not navigate or requery from a stale members panel after returning to an account", async () => {
    stubCommand("peer_info", group);
    stubCommand("group_members", [first]);
    const onopenchat = vi.fn();
    const view = mountPanel(-7, { onopenchat });
    await settle();
    buttonContaining(view.container, "Участники").click();
    await settle();
    const member = buttonContaining(view.container, "Rita");
    member.click();
    expect(onopenchat).toHaveBeenCalledWith({ id: 8, title: "Rita" });
    onopenchat.mockClear();
    activateAccount("222");
    member.click();
    activateAccount("111");
    member.click();
    expect(onopenchat).not.toHaveBeenCalled();
    buttonContaining(view.container, "Обновить список").click();
    await settle();
    expect(callsOf("group_members")).toHaveLength(1);
  });

  it("rejects a late profile after a slot switch", async () => {
    const profile = deferredInvoke("peer_info");
    const view = mountPanel(-7);
    await settle();
    activateAccount("222");
    profile.resolve(group);
    await settle();
    expect(view.container.textContent).not.toContain(group.title);
    expect(view.container.querySelector(".members-toggle")).toBeNull();
  });

  it("does not request members for a panel from an earlier account epoch", async () => {
    stubCommand("peer_info", group);
    const view = mountPanel(-7);
    await settle();
    activateAccount("222");
    activateAccount("111");
    buttonContaining(view.container, "Участники").click();
    await settle();
    expect(callsOf("group_members")).toHaveLength(0);
  });

  it("ignores members returned after the panel changes peer", async () => {
    stubCommand("peer_info", group);
    const request = deferredInvoke("group_members");
    const view = mountPanel(-7);
    await settle();
    buttonContaining(view.container, "Участники").click();
    await settle();
    stubCommand("peer_info", makePeerInfo(-9, [], { kind: "group", members: 10 }));
    await view.rerender({ peerId: -9 });
    await settle();
    request.resolve([first]);
    await settle();
    stubCommand("group_members", []);
    buttonContaining(view.container, "Участники").click();
    await settle();
    expect(view.container.textContent).not.toContain("Rita");
    expect(view.container.textContent).toContain("Список участников скрыт или пуст");
  });
});

describe("InfoPanel shared content privacy", () => {
  const enable = { hideBlockedMessages: true, hideBlockedReplies: true };
  const disable = { hideBlockedMessages: false, hideBlockedReplies: false };

  function mountShared(slot: string, privacy: typeof enable | null = enable, kind: PeerInfo["media"][number]["kind"] = "file") {
    activateAccount(slot);
    stubCommand("peer_info", makePeerInfo(7, [{ kind, count: 4 }], { kind: "group" }));
    const view = render(InfoPanel, { props: { peerId: 7, slot, privacy, onclose: vi.fn() } });
    flushSync();
    onTestCleanup(view.unmount);
    return view;
  }

  it("shows public links and masks private snippets/labels/targets", async () => {
    const hide = { kind: "spoiler", offset: 0, length: 11 };
    stubCommand("shared_media", [
      makeMessage(20, { text: "PRIVATE_TAG https://example.test/ok", entities: [hide] }),
      makeMessage(21, { text: "Hidden link", entities: [{ kind: "textUrl", offset: 0, length: 11, target: "https://example.test/private" }, hide] }),
    ]);
    const view = mountShared("837", disable, "link");
    await settle(); buttonContaining(view.container, "Ссылки").click(); await settle();
    expect(view.container.querySelector(".snippet")?.textContent?.trim()).toBe("•••••••••••");
    expect(view.container.querySelector(".link-target")).toBeNull();
    expect(view.container.textContent).not.toContain("Hidden link");
    expect(view.container.textContent).not.toContain("PRIVATE_TAG");
    expect(view.container.textContent).not.toContain("https://example.test/private");
    expect(view.container.querySelector(".link-entry button")?.textContent?.trim()).toBe("https://example.test/ok");
  });

  it("opens only eligible video notes, masks caption spoilers, retries decoder failures and restores focus", async () => {
    const row = makeMessage(381, {
      kind: "round", fileSize: 222, playable: true, text: "На фото секрет", entities: [{ kind: "spoiler", offset: 8, length: 6 }],
    });
    stubCommand("shared_media", [row, { ...row, id: 382, ephemeral: true }, { ...row, id: 383, exportProtected: true }]);
    stubCommand("message_file", "C:/fake/unique-round.mp4");
    const view = mountShared("2881", disable, "voice");
    await settle(); buttonContaining(view.container, "Голосовые и кружки").click(); await settle();
    const openers = view.container.querySelectorAll<HTMLButtonElement>(".round-open");
    expect(openers).toHaveLength(1);
    expect(view.container.querySelectorAll(".file-item")).toHaveLength(3);
    expect(callsOf("message_file")).toHaveLength(0);
    openers[0].focus(); openers[0].click(); await settle();
    expect(callsOf("message_file")[0].args[0]).toMatchObject({ peerId: 7, slot: "2881", messageId: 381 });
    expect(callsOf("message_image")).toHaveLength(0);
    const caption = view.container.querySelector<HTMLElement>(".profile-viewer-caption")!;
    expect(caption.textContent).toContain("На фото ••••••");
    expect(caption.textContent).not.toContain("секрет");
    buttonContaining(caption, "Показать спойлер").click(); await settle();
    expect(caption.textContent).toContain("На фото секрет");
    const video = view.container.querySelector<HTMLVideoElement>(".viewer video")!;
    video.dispatchEvent(new Event("error")); await settle();
    expect(view.container.querySelector('.viewer [role="alert"]')?.textContent).toContain("Не удалось открыть");
    stubCommand("message_file", "C:/fake/repaired.mp4");
    buttonContaining(view.container.querySelector<HTMLElement>(".viewer")!, "Повторить").click(); await settle();
    const next = view.container.querySelector<HTMLVideoElement>(".viewer video")!;
    expect(callsOf("message_file")).toHaveLength(2);
    expect(next.src).toContain("repaired.mp4");
    expect(next).toBeTruthy(); expect(next).not.toBe(video);
    video.dispatchEvent(new Event("error")); await settle();
    expect(view.container.querySelector('.viewer [role="alert"]')).toBeNull();
    view.container.querySelector<HTMLButtonElement>(".viewer-close")!.click(); await settle();
    expect(document.activeElement).toBe(openers[0]);
    expect(callsOf("mark_voice_read")).toHaveLength(0);
  });

  it("opens a playing GIF at its visible frame and forgets the frame on the next visit", async () => {
    const old = settings.autoplayGifs;
    const visible = new Set<() => void>();
    vi.stubGlobal("IntersectionObserver", class {
      targets = new Set<Element>();
      fire = () => this.cb([...this.targets].map(target => ({ target, isIntersecting: true }) as IntersectionObserverEntry), this as unknown as IntersectionObserver);
      constructor(private cb: IntersectionObserverCallback, opts?: IntersectionObserverInit) {
        if (opts?.rootMargin === "100px") visible.add(this.fire);
      }
      observe(el: Element) { this.targets.add(el); }
      unobserve(el: Element) { this.targets.delete(el); }
      disconnect() { visible.delete(this.fire); this.targets.clear(); }
    });
    try {
      settings.autoplayGifs = true;
      const row = makeMessage(691, { kind: "gif", playable: true, imageW: 400, imageH: 240 });
      stubCommand("shared_media", [row]);
      stubCommand("message_file", "C:/fake/timeline.mp4");
      const view = mountShared("7268", disable, "gif");
      await settle(); buttonContaining(view.container, "GIF").click(); await settle();
      visible.forEach(fire => fire());
      await vi.waitFor(() => expect(view.container.querySelector("button.image video")).not.toBeNull());
      const inline = view.container.querySelector<HTMLVideoElement>("button.image video")!;
      const tile = view.container.querySelector<HTMLButtonElement>("button.image")!;
      inline.currentTime = 3.75; tile.click(); await settle();
      const video = view.container.querySelector<HTMLVideoElement>(".viewer video")!;
      Object.defineProperties(video, { readyState: { value: 1 }, duration: { value: 6 } });
      video.dispatchEvent(new Event("loadedmetadata"));
      expect(video.currentTime).toBe(3.75);
      video.currentTime = 4;
      video.dispatchEvent(new Event("canplay"));
      expect(video.currentTime).toBe(4);
      view.container.querySelector<HTMLButtonElement>(".viewer-close")!.click(); await settle();
      inline.currentTime = 0; tile.click(); await settle();
      const next = view.container.querySelector<HTMLVideoElement>(".viewer video")!;
      Object.defineProperties(next, { readyState: { value: 1 }, duration: { value: 6 } });
      next.dispatchEvent(new Event("loadedmetadata"));
      expect(next.currentTime).toBe(0);
    } finally { settings.autoplayGifs = old; vi.unstubAllGlobals(); }
  });

  it("silences shared video on the screen mask without enabling autoplay on return", async () => {
    const old = settings.streamerMode;
    stubCommand("shared_media", [makeMessage(18, {
      kind: "video", imageW: 320, imageH: 180, playable: true, fileName: "board.mp4", duration: 30,
    })]);
    stubCommand("message_file", "C:/fake/board.mp4");
    try {
      const view = mountShared("819", disable, "media");
      await settle();
      buttonContaining(view.container, "Медиа").click();
      await settle();
      view.container.querySelector<HTMLButtonElement>("button.image")!.click();
      await settle();
      const media = view.container.querySelector<HTMLVideoElement>(".viewer video")!;
      expect(media).not.toBeNull();
      const pause = vi.spyOn(media, "pause");
      settings.streamerMode = true;
      await settle();
      expect.soft(pause).toHaveBeenCalled();
      settings.streamerMode = false;
      await settle();
      expect.soft(view.container.querySelector<HTMLVideoElement>(".viewer video")?.autoplay).not.toBe(true);
    } finally {
      settings.streamerMode = old;
    }
  });

  it("waits for initial settings and blocked peers and refilters loaded files on every change", async () => {
    const peers = deferredInvoke("moderation_blocked_peers");
    stubCommand("shared_media", [
      makeMessage(1, { kind: "file", fileName: "hidden.txt" }),
      makeMessage(2, { kind: "file", fileName: "reply.txt", senderId: 77, replyToId: 1 }),
      makeMessage(3, { kind: "file", fileName: "mine.txt", outgoing: true, replyToId: 1 }),
      makeMessage(4, { kind: "file", fileName: "visible.txt", senderId: 76 }),
    ]);
    const view = mountShared("810", null);
    await settle();
    buttonContaining(view.container, "Файлы").click();
    await settle();
    expect(callsOf("shared_media")).toHaveLength(0);
    await view.rerender({ privacy: enable });
    await settle();
    expect(callsOf("moderation_blocked_peers")).toHaveLength(1);
    expect(callsOf("shared_media")).toHaveLength(0);
    peers.resolve({ ready: true, revision: 1, peers: [42] });
    await settle();
    const files = () => Array.from(view.container.querySelectorAll(".file .name"), el => el.textContent);
    expect(files()).toEqual(["visible.txt", "mine.txt"]);
    expect(callsOf("quote_previews")).toHaveLength(0);
    await view.rerender({ privacy: { ...enable, hideBlockedReplies: false } });
    expect(files()).toEqual(["visible.txt", "mine.txt", "reply.txt"]);
    await view.rerender({ privacy: disable });
    expect(files()).toHaveLength(4);
    await view.rerender({ privacy: enable });
    acceptBlockedPeers("811", { ready: true, revision: 2, peers: [] });
    await settle();
    expect(files()).toHaveLength(2);
    acceptBlockedPeers("810", { ready: true, revision: 2, peers: [76] });
    await settle();
    expect(files()).toEqual(["mine.txt", "reply.txt", "hidden.txt"]);
    expect(callsOf("shared_media")).toHaveLength(1);
  });

  it("keeps links private until the cached author of a reply outside the page is known", async () => {
    acceptBlockedPeers("812", { ready: true, revision: 1, peers: [42] });
    const quotes = deferredInvoke("quote_previews");
    stubCommand("shared_media", [
      makeMessage(10, { text: "https://example.org/parent", senderId: 123, replyToId: 2 }),
      makeMessage(11, { text: "https://example.org/ok", senderId: 74 }),
    ]);
    const view = mountShared("812", enable, "link");
    await settle();
    buttonContaining(view.container, "Ссылки").click();
    await settle();
    expect(view.container.textContent).not.toContain("example.org/parent");
    expect(view.container.textContent).toContain("example.org/ok");
    expect(callsOf("quote_previews")[0]?.args[0]).toMatchObject({ slot: "812", peerId: 7, ids: [2] });
    quotes.resolve([{ id: 2, senderId: 42, outgoing: false }]);
    await settle();
    expect(view.container.textContent).not.toContain("example.org/parent");
    await view.rerender({ privacy: disable });
    expect(view.container.textContent).toContain("example.org/parent");
    await view.rerender({ privacy: enable });
    expect(view.container.textContent).not.toContain("example.org/parent");
    expect(callsOf("quote_previews")).toHaveLength(1);
  });

  it("closes a pending link confirmation when a sender becomes hidden and returns focus to the tab", async () => {
    acceptBlockedPeers("814", { ready: true, revision: 1, peers: [] });
    stubCommand("shared_media", [makeMessage(8, {
      text: "https://one.test", senderId: 42,
      entities: [{ kind: "textUrl", offset: 0, length: 16, target: "https://two.test/label" }],
    })]);
    const view = mountShared("814", enable, "link");
    await settle();
    const tab = buttonContaining(view.container, "Ссылки");
    tab.click();
    await settle();
    const link = view.container.querySelector<HTMLButtonElement>(".link-entry button")!;
    link.focus();
    link.click();
    await settle();
    expect(view.container.querySelector('[role="alertdialog"]')).not.toBeNull();
    acceptBlockedPeers("814", { ready: true, revision: 2, peers: [42] });
    await settle();
    expect(view.container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(view.container.textContent).not.toContain("two.test");
    expect(callsOf("open_checked_external_url")).toHaveLength(0);
    expect(document.activeElement).toBe(tab);
  });

  it("offers manual recovery after missing settings and an unavailable block list", async () => {
    stubCommand("get_settings", enable);
    stubCommand("moderation_blocked_peers", () => { throw new Error("offline"); });
    stubCommand("shared_media", [makeMessage(1, { kind: "file", fileName: "visible.txt", senderId: 54 })]);
    const view = mountShared("813", null);
    await settle();
    buttonContaining(view.container, "Файлы").click();
    await settle();
    buttonContaining(view.container, "Проверить настройки").click();
    await settle(10);
    expect(view.container.textContent).toContain("Не удалось загрузить список блокировок");
    expect(callsOf("shared_media")).toHaveLength(0);
    stubCommand("moderation_blocked_peers", { ready: true, revision: 1, peers: [42] });
    buttonContaining(view.container, "Повторить").click();
    await settle(10);
    expect(view.container.textContent).toContain("visible.txt");
    expect(callsOf("moderation_blocked_peers")).toHaveLength(2);
  });
});

describe("InfoPanel overlay resize", () => {
  it("honors the actual host width and Home/End without replacing a larger saved width", async () => {
    stubCommand("peer_info", makePeerInfo(7));
    const onresizewidth = vi.fn();
    const target = document.createElement("div");
    Object.defineProperty(target, "clientWidth", { configurable: true, value: 344 });
    document.body.append(target);
    const view = render(InfoPanel, { target, props: {
      peerId: 7, slot: "111", panelWidth: 600, horizontal: true, onresizewidth, onclose: vi.fn(),
    } });
    onTestCleanup(view.unmount);
    await settle();
    const grip = view.container.querySelector<HTMLElement>(".panel-resize-grip")!;
    const press = (key: string, init?: KeyboardEventInit) => grip.dispatchEvent(new KeyboardEvent("keydown", {
      key, bubbles: true, cancelable: true, ...init,
    }));
    expect(grip.getAttribute("aria-valuemax")).toBe("312");
    expect(grip.getAttribute("aria-valuenow")).toBe("312");
    press("ArrowLeft");
    press("Home", { ctrlKey: true });
    press("ArrowRight", { isComposing: true });
    expect(onresizewidth).not.toHaveBeenCalled();
    press("Home");
    expect(onresizewidth).toHaveBeenLastCalledWith(300);
    await view.rerender({ panelWidth: 300 });
    press("ArrowLeft");
    expect(onresizewidth).toHaveBeenLastCalledWith(312);
    press("End");
    expect(onresizewidth).toHaveBeenLastCalledWith(312);
  });
});

describe("InfoPanel deferred loading", () => {
  it("preserves modified shortcuts and only loads the selected media tab", async () => {
    stubCommand("peer_info", makePeerInfo(7, [{ kind: "media", count: 2 }, { kind: "file", count: 1 }]));
    stubCommand("shared_media", []);
    const view = mountPanel();
    await settle();
    const tabs = view.container.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    tabs[0].focus();
    tabs[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true, bubbles: true }));
    await settle();
    expect(document.activeElement).toBe(tabs[0]);
    expect(callsOf("shared_media")).toHaveLength(0);
    tabs[0].dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    await settle();
    expect(document.activeElement).toBe(tabs[1]);
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    const content = view.container.querySelector('[role="tabpanel"]')!;
    expect(content).not.toBeNull();
    expect(tabs[1].getAttribute("aria-controls")).toBe(content.id);
    expect(content.getAttribute("aria-labelledby")).toBe(tabs[1].id);
    expect(callsOf("shared_media")).toHaveLength(1);
  });

  it("docks with profile summary only, then loads last-seen at idle and media on tab select", async () => {
    vi.useFakeTimers();
    stubCommand("peer_info", makePeerInfo(7));
    const view = mountPanel(7, { docked: true });
    await settle();

    expect(callsOf("peer_info")).toHaveLength(1);
    expect(callsOf("contact_last_seen")).toHaveLength(0);
    expect(callsOf("shared_media")).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(0);
    await settle();
    expect(callsOf("contact_last_seen")).toHaveLength(1);
    expect(callsOf("shared_media")).toHaveLength(0);

    buttonContaining(view.container, "Файлы").click();
    await settle();
    expect(callsOf("shared_media")).toHaveLength(1);
  });

  it("does not start the idle last-seen request while the document is hidden", async () => {
    vi.useFakeTimers();
    setVisibility("hidden");
    stubCommand("peer_info", makePeerInfo(7));
    mountPanel(7, { docked: true });
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(callsOf("contact_last_seen")).toHaveLength(0);

    setVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    expect(callsOf("contact_last_seen")).toHaveLength(1);
  });

  it("ignores shared files from a previous account epoch even after switching back", async () => {
    stubCommand("peer_info", makePeerInfo(7));
    const files = deferredInvoke("shared_media");
    const view = mountPanel();
    await settle();
    buttonContaining(view.container, "Файлы").click();
    await settle();
    activateAccount("222");
    activateAccount("111");
    files.resolve([makeMessage(10, { kind: "file", fileName: "stale.txt" })]);
    await settle();
    expect(view.container.textContent).not.toContain("stale.txt");
  });

  it("advances shared files across overlapping pages and stops at a repeated cursor", async () => {
    const observer = globalThis.IntersectionObserver;
    let intersect: (() => void) | undefined;
    globalThis.IntersectionObserver = class extends observer {
      constructor(private callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        super(callback, options);
      }
      override observe(element: Element) {
        if (element.classList.contains("sentinel")) {
          intersect = () => this.callback([{ isIntersecting: true, target: element } as IntersectionObserverEntry], this);
        }
      }
    };
    try {
      stubCommand("peer_info", makePeerInfo(7, [{ kind: "file", count: 4 }]));
      stubCommand("shared_media", ([args]: unknown[]) => {
        const before = (args as { beforeId: number | null }).beforeId;
        const ids = before === null ? [9, 8] : before === 8 ? [8, 7, 7, 6] : [6];
        return ids.map((id) => makeMessage(id, { kind: "file", fileName: String(id) + ".txt" }));
      });
      const view = mountPanel();
      await settle();
      buttonContaining(view.container, "Файлы").click();
      await settle();
      intersect!();
      await settle();
      expect([...view.container.querySelectorAll(".file .name")].map((e) => e.textContent)).toEqual([
        "9.txt", "8.txt", "7.txt", "6.txt",
      ]);
      intersect!();
      await settle();
      expect(view.container.querySelector(".sentinel")).toBeNull();
      expect(callsOf("shared_media")).toHaveLength(3);
    } finally {
      globalThis.IntersectionObserver = observer;
    }
  });

  it("retries a failed shared-media page instead of marking it done", async () => {
    stubCommand("peer_info", makePeerInfo(7));
    const failed = deferredInvoke("shared_media");
    const view = mountPanel();
    await settle();
    buttonContaining(view.container, "Файлы").click();
    await settle();

    failed.reject({ code: "NETWORK", message: "offline", waitSeconds: null });
    await settle();
    expect(view.container.textContent).toContain("Нет связи с Telegram");
    expect(view.container.textContent).not.toContain("Пусто");

    const retried = deferredInvoke("shared_media");
    buttonContaining(view.container, "Повторить").click();
    retried.resolve([makeMessage(10, { kind: "file", fileName: "retry.txt" })]);
    await settle();

    expect(callsOf("shared_media")).toHaveLength(2);
    expect(view.container.textContent).toContain("retry.txt");
  });

  it("retries a failed profile-summary request", async () => {
    const failed = deferredInvoke<PeerInfo>("peer_info");
    const view = mountPanel();
    failed.reject({ code: "NETWORK", message: "offline", waitSeconds: null });
    await settle();
    expect(view.container.textContent).toContain("Нет связи с Telegram");

    const retried = deferredInvoke<PeerInfo>("peer_info");
    buttonContaining(view.container, "Повторить").click();
    retried.resolve(makePeerInfo(7));
    await settle();

    expect(callsOf("peer_info")).toHaveLength(2);
    expect(view.container.textContent).toContain("Peer 7");
  });
});

describe("InfoPanel stale responses and busy guards", () => {
  it("leaves Escape to IME composition and to an earlier key handler", async () => {
    stubCommand("peer_info", makePeerInfo(7));
    const view = mountPanel();
    const close = vi.fn();
    await view.rerender({ onclose: close });
    for (const init of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }, {}]) {
      const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init });
      if (!Object.keys(init).length) event.preventDefault();
      window.dispatchEvent(event);
    }
    expect(close).not.toHaveBeenCalled();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(close).toHaveBeenCalledOnce();
  });

  it("does not export files or mute from a stale account visit", async () => {
    stubCommand("peer_info", makePeerInfo(7));
    stubCommand("shared_media", [makeMessage(10, { kind: "file", fileName: "visit.txt" })]);
    const view = mountPanel();
    await settle();
    buttonContaining(view.container, "Файлы").click();
    await settle();
    activateAccount("222");
    activateAccount("111");
    buttonContaining(view.container, "Уведомления").click();
    buttonContaining(view.container, "visit.txt").click();
    await settle();
    expect(callsOf("set_muted")).toHaveLength(0);
    expect(callsOf("save_file")).toHaveLength(0);
  });

  it("ignores a pending mute and file save after an account round trip", async () => {
    stubCommand("peer_info", makePeerInfo(7));
    stubCommand("shared_media", [makeMessage(10, { kind: "file", fileName: "visit.txt" })]);
    const mute = deferredInvoke<void>("set_muted");
    const save = deferredInvoke<string>("save_file");
    const onmuted = vi.fn();
    const view = mountPanel(7, { onmuted });
    await settle();
    buttonContaining(view.container, "Файлы").click();
    await settle();
    buttonContaining(view.container, "Уведомления").click();
    buttonContaining(view.container, "visit.txt").click();
    await settle();
    activateAccount("222");
    activateAccount("111");
    mute.resolve(undefined);
    save.resolve("C:/stale/visit.txt");
    await settle();
    expect(onmuted).not.toHaveBeenCalled();
    expect(view.container.textContent).not.toContain("C:/stale/");
  });

  it("keeps all displayed and copied profile IDs consistent if the supplied raw ID is invalid", async () => {
    stubCommand("peer_info", makePeerInfo(7, [], { technical: { rawId: "abc", peerType: "user", flags: [] } }));
    const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    const view = mountPanel();
    await settle();
    buttonContaining(view.container, "Технические данные").click();
    await settle();
    view.container.querySelector<HTMLButtonElement>('[aria-label="Скопировать ID 7"]')!.click();
    await settle();
    expect(copy).toHaveBeenLastCalledWith("7");
    expect(JSON.parse(view.container.querySelector("pre")!.textContent!).id.raw).toBe("7");
    buttonContaining(view.container, "Копировать сводку").click();
    await settle();
    expect(copy).toHaveBeenLastCalledWith(expect.stringContaining("ID: 7"));
  });

  it("reports a denied clipboard request for a group link", async () => {
    stubCommand("peer_info", makePeerInfo(-7, [], { kind: "group", username: "group_name" }));
    const copy = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
    const view = mountPanel(-7);
    await settle();
    const seq = toastState.seq;
    buttonContaining(view.container, "Ссылка").click();
    await settle();
    expect(copy).toHaveBeenCalledWith("https://t.me/group_name");
    expect(toastState.seq).toBeGreaterThan(seq);
    expect(toastState.kind).toBe("error");
    expect(view.container.textContent).not.toContain("Скопировано");
  });

  it("avoids last-seen lookups for groups", async () => {
    vi.useFakeTimers();
    stubCommand("peer_info", makePeerInfo(-7, [], { kind: "group" }));
    mountPanel(-7);
    await settle();
    await vi.advanceTimersByTimeAsync(10);
    expect(callsOf("contact_last_seen")).toHaveLength(0);
  });

  it("does not publish a mute response captured for the previous peer", async () => {
    stubCommand("peer_info", (args: unknown[]) => {
      const payload = args[0] as { peerId: number };
      return makePeerInfo(payload.peerId);
    });
    const pending = deferredInvoke<void>("set_muted");
    const onmuted = vi.fn();
    const view = mountPanel(7, { onmuted });
    await settle();

    buttonContaining(view.container, "Уведомления").click();
    await view.rerender({ peerId: 8 });
    await settle();
    pending.resolve(undefined);
    await settle();

    expect(onmuted).not.toHaveBeenCalled();
    expect(view.container.textContent).toContain("Peer 8");
    expect(view.getByRole("switch", { name: "Уведомления" }).getAttribute("aria-checked")).toBe("true");
  });

  it("allows only one save for a message while the request is pending", async () => {
    stubCommand("peer_info", makePeerInfo(7));
    stubCommand("shared_media", [makeMessage(10, { kind: "file", fileName: "one.txt" })]);
    const pending = deferredInvoke<string>("save_file");
    const view = mountPanel();
    await settle();
    buttonContaining(view.container, "Файлы").click();
    await settle();

    const save = view.container.querySelector<HTMLButtonElement>("button.item.file");
    expect(save).not.toBeNull();
    save!.click();
    flushSync();
    save!.click();
    await settle();
    expect(callsOf("save_file")).toHaveLength(1);

    pending.resolve("C:/Downloads/one.txt");
    await settle();
    expect(view.container.textContent).toContain("Сохранено");
  });

  it("does not apply an old save completion to the same message id on a new peer", async () => {
    stubCommand("peer_info", (args: unknown[]) => {
      const payload = args[0] as { peerId: number };
      return makePeerInfo(payload.peerId);
    });
    stubCommand("shared_media", (args: unknown[]) => {
      const payload = args[0] as { peerId: number };
      return [makeMessage(10, { peerId: payload.peerId, kind: "file", fileName: `peer-${payload.peerId}.txt` })];
    });
    const pending = deferredInvoke<string>("save_file");
    const view = mountPanel();
    await settle();
    buttonContaining(view.container, "Файлы").click();
    await settle();
    view.container.querySelector<HTMLButtonElement>("button.item.file")!.click();
    await settle();

    await view.rerender({ peerId: 8 });
    await settle();
    buttonContaining(view.container, "Файлы").click();
    await settle();
    expect(view.container.textContent).toContain("peer-8.txt");

    pending.resolve("C:/Downloads/peer-7.txt");
    await settle();
    expect(view.container.textContent).not.toContain("Сохранено");
  });
});

describe("InfoPanel warnings, Scam Registry, and Link Guard", () => {
  it("renders distinct Telegram scam and fake indicators when both are true", async () => {
    stubCommand(
      "peer_info",
      makePeerInfo(7, [], { telegramWarnings: { scam: true, fake: true } }),
    );
    const view = mountPanel(7, { onopenchat: vi.fn() });
    await settle();

    expect(view.container.textContent).toContain("Метка Telegram: Мошенничество (Scam)");
    expect(view.container.textContent).toContain("Метка Telegram: Фейк (Fake)");

    // Scam/fake warnings must appear above the Message/Gift action buttons.
    const warnings = view.container.querySelector(".warnings")!;
    const actions = view.container.querySelector(".actions")!;
    expect(warnings.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("looks up local Scam Registry only when enabled and routes evidenceUrl via Link Guard", async () => {
    stubCommand("peer_info", makePeerInfo(7, []));
    stubCommand("scam_registry_lookup", {
      userId: "7",
      sourceId: "scam-db",
      evidenceUrl: "https://bit.ly/evidence-7",
      expiresAt: 1_900_000_000,
    });

    const disabledView = mountPanel(7);
    await settle();
    expect(callsOf("scam_registry_lookup")).toHaveLength(0);
    disabledView.unmount();

    settings.scamRegistryEnabled = true;
    const enabledView = mountPanel(7);
    await settle();
    expect(callsOf("scam_registry_lookup")).toHaveLength(1);
    expect(enabledView.container.textContent).toContain("Есть запись в scam-db");

    const evidenceBtn = buttonContaining(enabledView.container, "https://bit.ly/evidence-7");
    evidenceBtn.focus();
    evidenceBtn.click();
    await settle();

    const dialog = enabledView.container.querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(callsOf("open_checked_external_url")).toHaveLength(0);

    buttonContaining(dialog as HTMLElement, "Открыть").click();
    await settle();
    expect(callsOf("open_checked_external_url")).toHaveLength(1);
    expect(callsOf("open_checked_external_url")[0].args[0]).toEqual({
      url: "https://bit.ly/evidence-7",
    });
  });

  it("extracts textUrl entities in Links tab, prompts on mismatch, restores focus, and resets on peer switch", async () => {
    stubCommand("peer_info", (args: unknown[]) => {
      const payload = args[0] as { peerId: number };
      return makePeerInfo(payload.peerId, [{ kind: "link", count: 1 }], {
        inviteLink: "https://t.me/+invite7",
      });
    });
    stubCommand("shared_media", [
      makeMessage(10, {
        text: "Проверьте https://bank.com для входа",
        entities: [
          {
            kind: "textUrl",
            offset: "Проверьте ".length,
            length: "https://bank.com".length,
            target: "https://evil.example/login?utm_source=tg&step=1",
          },
        ],
      }),
    ]);

    const view = mountPanel(7);
    await settle();
    buttonContaining(view.container, "Ссылки").click();
    await settle();

    const linkBtn = buttonContaining(view.container, "https://bank.com");
    expect(view.container.textContent).toContain("https://evil.example/login");
    linkBtn.focus();
    linkBtn.click();
    await vi.waitFor(
      () => expect(view.container.querySelector('[role="alertdialog"]')).not.toBeNull(),
      { timeout: 5000 },
    );
    await settle();

    const dialog = view.container.querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("evil.example");
    expect(callsOf("open_checked_external_url")).toHaveLength(0);

    buttonContaining(dialog as HTMLElement, "Отмена").click();
    await settle();
    expect(view.container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(linkBtn);
    expect(callsOf("open_checked_external_url")).toHaveLength(0);

    // Re-open confirmation and switch peer while dialog is open -> resets without opening.
    linkBtn.click();
    await settle();
    expect(view.container.querySelector('[role="alertdialog"]')).not.toBeNull();

    await view.rerender({ peerId: 8 });
    await settle();
    expect(view.container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(callsOf("open_checked_external_url")).toHaveLength(0);

    // Invite link goes through open_checked_external_url when allowed.
    buttonContaining(view.container, "https://t.me/+invite7").click();
    await settle();
    expect(callsOf("open_checked_external_url")).toHaveLength(1);
    expect(callsOf("open_checked_external_url")[0].args[0]).toEqual({
      url: "https://t.me/+invite7",
    });
  });

  it("respects linkGuardMode and linkGuardAllowlist in InfoPanel", async () => {
    stubCommand(
      "peer_info",
      makePeerInfo(7, [], { inviteLink: "https://bit.ly/safe-invite" }),
    );
    settings.linkGuardMode = "warn";
    settings.linkGuardAllowlist = ["bit.ly"];

    const view = mountPanel(7);
    await settle();
    buttonContaining(view.container, "https://bit.ly/safe-invite").click();
    await settle();

    expect(view.container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(callsOf("open_checked_external_url")).toHaveLength(1);
    expect(callsOf("open_checked_external_url")[0].args[0]).toEqual({
      url: "https://bit.ly/safe-invite",
    });
  });

  it("keeps the numeric profile ID behind technical details and copies it on click", async () => {
    const prevClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    try {
      stubCommand("peer_info", makePeerInfo(1930060042, [], { kind: "user", title: "Alex" }));

      const view = mountPanel(1930060042);
      await settle();

      expect(view.container.querySelector('[aria-label="Скопировать ID 1930060042"]')).toBeNull();
      buttonContaining(view.container, "Технические данные").click();
      await settle();
      const pill = view.container.querySelector<HTMLButtonElement>('[aria-label="Скопировать ID 1930060042"]');
      expect(pill).not.toBeNull();
      expect(pill?.textContent?.trim()).toBe("ID1930060042");
      expect(pill?.querySelector("path")?.getAttribute("d")).toBe(ALPHA_SMALL_ICONS.copy?.path ?? ICON_PATHS.copy);

      pill?.click();
      await settle();
      expect(writeText).toHaveBeenCalledWith("1930060042");
      expect(pill?.querySelector("path")?.getAttribute("d")).toBe(ICON_PATHS["check-circle"]);
    } finally {
      if (prevClipboard) {
        Object.defineProperty(navigator, "clipboard", prevClipboard);
      } else {
        delete (navigator as unknown as Record<string, unknown>).clipboard;
      }
    }
  });

  it("falls back from malformed technical.rawId and stays clean when clipboard rejects", async () => {
    const prevClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    try {
      stubCommand(
        "peer_info",
        makePeerInfo(1930060042, [], {
          kind: "user",
          title: "Alex",
          technical: {
            rawId: "not-a-number",
            peerType: "user",
            flags: [],
          },
        }),
      );

      const view = mountPanel(1930060042);
      await settle();

      expect(view.container.querySelector('[aria-label="Скопировать ID 1930060042"]')).toBeNull();
      buttonContaining(view.container, "Технические данные").click();
      await settle();
      const pill = view.container.querySelector<HTMLButtonElement>('[aria-label="Скопировать ID 1930060042"]');
      expect(pill?.textContent?.trim()).toBe("ID1930060042");

      const seqBefore = toastState.seq;
      pill?.click();
      await settle();
      expect(writeText).toHaveBeenCalledWith("1930060042");
      expect(pill?.textContent?.trim()).toBe("ID1930060042");
      expect(toastState.seq).toBeGreaterThan(seqBefore);
      expect(toastState.kind).toBe("error");
      expect(toastState.text).toContain("Не удалось скопировать");
    } finally {
      if (prevClipboard) {
        Object.defineProperty(navigator, "clipboard", prevClipboard);
      } else {
        delete (navigator as unknown as Record<string, unknown>).clipboard;
      }
    }
  });

  it("renders clickable URL and @username links in profile bio and supports horizontal layout toggle", async () => {
    stubCommand(
      "peer_info",
      makePeerInfo(77, [], {
        kind: "user",
        title: "Moon",
        about: "im da moon | https://t.me/+CC4KWK3EcpNhZDQy @ellada_dev",
      }),
    );

    const ontogglehorizontal = vi.fn();
    const target = document.createElement("div");
    document.body.append(target);
    const view = render(InfoPanel, {
      target,
      props: {
        peerId: 77,
        slot: "111",
        docked: true,
        horizontal: true,
        panelWidth: 600,
        ontogglehorizontal,
        onclose: vi.fn(),
        onmuted: vi.fn(),
      },
    });
    flushSync();
    onTestCleanup(view.unmount);
    await settle();

    expect(view.container.querySelector(".panel.horizontal")).not.toBeNull();
    const bioLinks = [...view.container.querySelectorAll<HTMLButtonElement>(".about .bio-link")];
    expect(bioLinks.map((el) => el.textContent?.trim())).toEqual([
      "https://t.me/+CC4KWK3EcpNhZDQy",
      "@ellada_dev",
    ]);

    const toggleBtn = view.container.querySelector<HTMLButtonElement>(".sheet-layout-btn");
    expect(toggleBtn).not.toBeNull();
    toggleBtn!.click();
    expect(ontogglehorizontal).toHaveBeenCalledTimes(1);
  });

  it("ignores diagonal header drags and interactive-element drags while allowing horizontal dismiss", async () => {
    stubCommand("peer_info", makePeerInfo(81, [], { kind: "user", title: "Diag User" }));
    const onclose = vi.fn();
    const onpinchange = vi.fn();
    const target = document.createElement("div");
    document.body.append(target);
    const view = render(InfoPanel, {
      target,
      props: {
        peerId: 81,
        slot: "111",
        docked: true,
        canpin: true,
        panelWidth: 360,
        onpinchange,
        onclose,
        onmuted: vi.fn(),
      },
    });
    flushSync();
    onTestCleanup(view.unmount);
    await settle();

    const panel = view.container.querySelector<HTMLElement>(".panel")!;
    Object.defineProperty(panel, "clientWidth", { configurable: true, value: 360 });
    const header = panel.querySelector<HTMLElement>("header")!;

    const makePtr = (type: string, clientX: number, clientY: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clientX", { value: clientX });
      Object.defineProperty(event, "clientY", { value: clientY });
      Object.defineProperty(event, "button", { value: 0 });
      Object.defineProperty(event, "pointerId", { value: 7 });
      Object.defineProperty(event, "isPrimary", { value: true });
      return event;
    };

    // Diagonal drag (60px X, 200px Y @ 360px width) crosses naive X threshold (57.6px)
    // but must NOT dismiss or unpin the panel because vertical axis dominates.
    header.dispatchEvent(makePtr("pointerdown", 100, 20));
    header.dispatchEvent(makePtr("pointermove", 160, 220));
    header.dispatchEvent(makePtr("pointerup", 160, 220));
    await settle();
    expect(onclose).not.toHaveBeenCalled();
    expect(onpinchange).not.toHaveBeenCalled();

    // Drag starting on an interactive button inside header must NOT dismiss.
    const closeBtn = header.querySelector<HTMLButtonElement>("button")!;
    closeBtn.dispatchEvent(makePtr("pointerdown", 100, 20));
    closeBtn.dispatchEvent(makePtr("pointermove", 200, 22));
    closeBtn.dispatchEvent(makePtr("pointerup", 200, 22));
    await settle();
    expect(onclose).not.toHaveBeenCalled();
    expect(onpinchange).not.toHaveBeenCalled();

    // Genuine horizontal drag right (80px X, 5px Y @ 360px) dismisses docked panel.
    header.dispatchEvent(makePtr("pointerdown", 100, 20));
    header.dispatchEvent(makePtr("pointermove", 180, 25));
    header.dispatchEvent(makePtr("pointerup", 180, 25));
    await settle();
    expect(onclose).toHaveBeenCalledTimes(1);
    expect(onpinchange).not.toHaveBeenCalled();
  });

  it("handles 300/340/380/480/560px widths, Media -> Files -> Media round-trip, and rejects late peer response", async () => {
    acceptBlockedPeers("111", { ready: true, revision: 1, peers: [] });
    let resolveFirstMedia!: (rows: Message[]) => void;
    let resolveFirstFiles!: (rows: Message[]) => void;
    const firstPeerMedia = new Promise<Message[]>((resolve) => { resolveFirstMedia = resolve; });
    const firstPeerFiles = new Promise<Message[]>((resolve) => { resolveFirstFiles = resolve; });
    stubCommand("peer_info", (args: unknown[]) => {
      const payload = args[0] as { peerId: number };
      return makePeerInfo(
        payload.peerId,
        [
          { kind: "media", count: 1 },
          { kind: "file", count: 1 },
        ],
        { kind: "user", title: `Peer ${payload.peerId}` },
      );
    });
    stubCommand("shared_media", (args: unknown[]) => {
      const payload = args[0] as { peerId: number; kind: string };
      if (payload.peerId === 91) {
        return payload.kind === "file" ? firstPeerFiles : firstPeerMedia;
      }
      return [
        makeMessage(500, {
          peerId: payload.peerId,
          kind: "file",
          fileName: `peer-${payload.peerId}-${payload.kind}.pdf`,
        }),
      ];
    });

    const view = mountPanel(91, { docked: false });
    await settle();
    const panel = view.container.querySelector<HTMLElement>(".panel")!;
    for (const width of [300, 340, 380, 480, 560]) {
      await view.rerender({ panelWidth: width });
      await settle();
      expect(panel.style.getPropertyValue("--info-panel-w")).toBe(`${width}px`);
    }

    // Media -> Files -> Media round-trip without throwing or dropping the panel.
    buttonContaining(view.container, "Медиа").click();
    await settle();
    buttonContaining(view.container, "Файлы").click();
    await settle();
    buttonContaining(view.container, "Медиа").click();
    await settle();

    // Switch peer BEFORE peer 91's deferred media/files resolve -> stale payloads must not leak.
    await view.rerender({ peerId: 92 });
    await settle();
    buttonContaining(view.container, "Файлы").click();
    await settle(10);
    expect(view.container.textContent).toContain("peer-92-file.pdf");

    resolveFirstFiles([makeMessage(1, { peerId: 91, kind: "file", fileName: "stale-peer-91.pdf" })]);
    resolveFirstMedia([makeMessage(2, { peerId: 91, kind: "photo" })]);
    await settle(10);
    expect(view.container.textContent).not.toContain("stale-peer-91.pdf");
    expect(view.container.textContent).toContain("peer-92-file.pdf");
  });

  it("E5: opens AdminAndAuditModal for groups/channels, hides for users, handles FORBIDDEN, and closes on peer switch", async () => {
    stubCommand("peer_info", (args: unknown[]) => {
      const payload = args[0] as { peerId: number };
      return payload.peerId === 200
        ? makePeerInfo(200, [], { kind: "group", title: "Команда" })
        : makePeerInfo(payload.peerId, [], { kind: "user", title: `User ${payload.peerId}` });
    });
    stubCommand("chat_permissions", () => ({
      canViewAdmins: true,
      canViewAdminLog: true,
      canSendPolls: false,
      canPinMessages: false,
      canDeleteMessages: false,
      canBanUsers: false,
      isCreator: false,
      isAdmin: true,
    }));
    stubCommand("chat_admins", () => {
      throw { code: "FORBIDDEN", message: "CHAT_ADMIN_REQUIRED" };
    });
    stubCommand("chat_admin_log", () => ({ entries: [], nextMaxId: null, hasMore: false }));

    // User peer must not show the admin/audit button.
    const userView = mountPanel(101);
    await settle(6);
    expect(userView.container.querySelector(".admin-audit-trigger")).toBeNull();
    userView.unmount();

    // Group peer shows the trigger and opens AdminAndAuditModal.
    const groupView = mountPanel(200);
    await settle(6);
    const trigger = groupView.container.querySelector<HTMLButtonElement>(".admin-audit-trigger")!;
    expect(trigger).not.toBeNull();
    trigger.click();
    await vi.dynamicImportSettled();
    await settle(8);

    const dialog = document.querySelector<HTMLElement>(".admin-audit-modal");
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("отозваны");

    // Switching peer closes AdminAndAuditModal cleanly.
    await groupView.rerender({ peerId: 101 });
    await settle(8);
    expect(document.querySelector(".admin-audit-modal")).toBeNull();
  });
});
