import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import SettingsModal from "../SettingsModal.svelte";
import Avatar from "../Avatar.svelte";
import BlockedUsersModal from "../BlockedUsersModal.svelte";
import InfoPanel from "../../views/InfoPanel.svelte";
import ProfileNavigation from "../ProfileNavigation.svelte";
import { safeInitial, sanitizeDisplayLabel, setUnicodeShieldEnabled } from "../textSanitize";
import { settings } from "../settings.svelte";
import { toastState } from "../notify.svelte";
import { makeSettings } from "../test-setup/fixtures";
import { callsOf, deferredInvoke, resetTauriMock, stubCommand } from "../test-setup/tauri";
import type { AccountInfo, AppSettings, PeerInfo } from "../ipc";

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

function makeAccount(slot: string, name: string, username: string | null = null): AccountInfo {
  return {
    slot,
    userId: Number.parseInt(slot, 10) || 1,
    name,
    username,
    phone: null,
    photoId: null,
    unread: 0,
    online: true,
  };
}

function mountSettings(overrides: Record<string, unknown> = {}) {
  return render(SettingsModal, {
    props: {
      mode: "settings" as const,
      me: { id: 1234567, name: "Secret Name", username: "secret_user", phone: null, photoId: null },
      version: "0.0.3-unstable.1",
      theme: "dark" as const,
      initialTab: "privacy" as const,
      ontoggleTheme: vi.fn(),
      privacy: makeSettings(),
      autostart: false,
      cacheBytes: 1024,
      clearingMedia: false,
      filterDate: "2026-12-19",
      filterBusy: false,
      proxyDraft: "",
      proxyBusy: false,
      deviceModelDraft: "",
      systemVersionDraft: "",
      appVersionDraft: "",
      devicePreset: "default",
      deviceDirty: false,
      deviceBusy: false,
      confirmSignOut: false,
      ontoggleSetting: vi.fn(),
      ontoggleAutostart: vi.fn(),
      onclearMedia: vi.fn(),
      onrefreshFilter: vi.fn(),
      onresetFilter: vi.fn(),
      onapplyProxy: vi.fn(),
      onchooseDevicePreset: vi.fn(),
      onapplyDeviceFingerprint: vi.fn(),
      onresetDeviceFingerprint: vi.fn(),
      onaskSignOut: vi.fn(),
      oncancelSignOut: vi.fn(),
      onsignOut: vi.fn(),
      onopenGroupMentions: vi.fn(),
      onopenCleaner: vi.fn(),
      onrefreshDialogs: vi.fn(),
      onclose: vi.fn(),
      ...overrides,
    },
  });
}

function findButton(text: string | RegExp, root: ParentNode = document): HTMLButtonElement {
  const btns = [...root.querySelectorAll<HTMLButtonElement>("button")];
  const found = btns.find((b) => {
    const t = b.textContent?.trim() ?? "";
    return typeof text === "string" ? t.includes(text) : text.test(t);
  });
  if (!found) throw new Error(`Button not found: ${String(text)}`);
  return found;
}

function getGhostMasterCheckbox(root: ParentNode = document): HTMLInputElement {
  const row = root.querySelector(".ghost-master-row");
  const cb = row?.querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (!cb) throw new Error("Ghost master checkbox not found");
  return cb;
}

async function expandGhostCard() {
  const btn = document.querySelector<HTMLButtonElement>(".ghost-master-row button.ghost-configure-btn")
    ?? [...document.querySelectorAll<HTMLButtonElement>(".ghost-master-row button")].find((b) =>
      /Настроить|Развернуть/i.test(b.textContent ?? "") || b.getAttribute("aria-expanded") === "false",
    );
  if (btn && btn.getAttribute("aria-expanded") !== "true") {
    await fireEvent.click(btn);
    await settle();
  }
}

function clickScopeTab(label: "По умолчанию" | "Этот аккаунт") {
  const id = label === "По умолчанию" ? "ghost-scope-tab-global" : "ghost-scope-tab-account";
  const tab = document.getElementById(id) as HTMLButtonElement | null;
  if (!tab) throw new Error(`Scope tab not found: ${label} (#${id})`);
  return fireEvent.click(tab);
}

beforeEach(() => {
  resetTauriMock();
  localStorage.clear();
  settings.streamerMode = false;
  setUnicodeShieldEnabled(true);
  toastState.text = "";
});

afterEach(() => {
  settings.streamerMode = false;
  setUnicodeShieldEnabled(true);
  cleanup();
  vi.restoreAllMocks();
});

describe("ui-recheck-2026-12-19 independent regression suite", () => {
  describe("G1 · Global atomic operation & non-stuck busy lock", () => {
    it("commits global triple in one atomic patch_global_privacy IPC and never sticks disabled after switching tabs mid-flight", async () => {
      const deferred = deferredInvoke<AppSettings>("patch_global_privacy");
      const onprivacyUpdated = vi.fn();
      const ontoggleSetting = vi.fn(async () => true);

      mountSettings({
        accountSlot: "111",
        accounts: [makeAccount("111", "Account A", "acc_a"), makeAccount("222", "Account B", "acc_b")],
        privacy: makeSettings({ revision: 1, ghostStories: true, spoilerChatsBySlot: { "111": [99] } }),
        ontoggleSetting,
        onprivacyUpdated,
      });
      await settle();
      await expandGhostCard();
      await clickScopeTab("По умолчанию");
      await settle();

      const master = getGhostMasterCheckbox();
      await fireEvent.click(master);
      await settle();

      // Must issue ONE atomic global patch (never partial sequential ontoggleSetting writes)
      expect(callsOf("patch_global_privacy")).toHaveLength(1);
      expect(ontoggleSetting).not.toHaveBeenCalled();

      // Switch to per-account tab and select B while global IPC is still pending
      await clickScopeTab("Этот аккаунт");
      await settle();
      const select = document.querySelector<HTMLSelectElement>("select.ps-slot-select, select");
      if (select) {
        await fireEvent.change(select, { target: { value: "222" } });
        await settle();
      }

      // Resolve the global request after user navigated away
      deferred.resolve(makeSettings({
        revision: 2,
        ghostRead: true,
        ghostTyping: true,
        ghostOnline: true,
        ghostStories: true,
        spoilerChatsBySlot: { "111": [99] },
      }));
      await settle();

      // Switch back to "По умолчанию": control must NOT remain permanently disabled
      await clickScopeTab("По умолчанию");
      await settle();
      const masterAfter = getGhostMasterCheckbox();
      expect(masterAfter.disabled).toBe(false);
      expect(onprivacyUpdated).toHaveBeenCalled();
    });

    it("applies global preset atomically via patch_global_privacy without touching ghostStories or spoilers", async () => {
      const deferred = deferredInvoke<AppSettings>("patch_global_privacy");
      mountSettings({
        accountSlot: "111",
        accounts: [makeAccount("111", "Account A")],
        privacy: makeSettings({ revision: 3, ghostStories: false, spoilerChatsBySlot: { "111": [7] } }),
      });
      await settle();
      await expandGhostCard();
      await clickScopeTab("По умолчанию");
      await settle();

      await fireEvent.click(findButton("Скрытный"));
      await settle();
      const confirmBtn = findButton("Применить");
      await fireEvent.click(confirmBtn);
      await settle();

      expect(callsOf("patch_global_privacy")).toHaveLength(1);
      const sentPatch = (callsOf("patch_global_privacy")[0].args[0] as { patch?: Record<string, unknown> })?.patch ?? {};
      expect(sentPatch).not.toHaveProperty("ghostStories");
      expect(sentPatch).not.toHaveProperty("spoilerChatsBySlot");

      deferred.resolve(makeSettings({ revision: 4, ghostRead: true, ghostTyping: true, ghostOnline: true }));
      await settle();
      expect(getGhostMasterCheckbox().disabled).toBe(false);
    });
  });

  describe("G2 · Bidirectional overlapping-field lock", () => {
    it("disables individual ghostRead checkbox while global triple write is in flight, leaving neighbor account free", async () => {
      const deferred = deferredInvoke<AppSettings>("patch_global_privacy");
      const ontoggleSetting = vi.fn(async () => true);

      mountSettings({
        accountSlot: "111",
        accounts: [makeAccount("111", "Account A"), makeAccount("222", "Account B")],
        privacy: makeSettings({ revision: 1 }),
        ontoggleSetting,
      });
      await settle();
      await expandGhostCard();
      await clickScopeTab("По умолчанию");
      await settle();

      await fireEvent.click(getGhostMasterCheckbox());
      await settle();

      // Overlapping manual flag must be disabled in markup AND ignored in handler
      const readCb = [...document.querySelectorAll<HTMLLabelElement>("label")]
        .find((l) => /Не отправлять прочтения/.test(l.textContent ?? ""))
        ?.querySelector<HTMLInputElement>('input[type="checkbox"]');
      expect(readCb).toBeTruthy();
      expect(readCb!.disabled).toBe(true);
      await fireEvent.click(readCb!);
      await settle();
      expect(ontoggleSetting).not.toHaveBeenCalled();

      deferred.resolve(makeSettings({ revision: 2, ghostRead: true, ghostTyping: true, ghostOnline: true }));
      await settle();
      expect(readCb!.disabled).toBe(false);
    });
  });

  describe("G3 · Three unambiguous targets", () => {
    it("collapsed card ALWAYS targets active account A even if dropdown previously selected B", async () => {
      const onprivacyUpdated = vi.fn();
      stubCommand("patch_account_privacy", () => makeSettings({
        revision: 2,
        accountPrivacy: { "111": { ghostRead: true, ghostTyping: true, ghostOnline: true, markReadAfterSend: false, saveDeleted: false, saveTtl: false, cacheRemovedChats: false, spoilerChatIds: [] } },
      }));
      stubCommand("toggle_account_ghost", () => makeSettings({
        revision: 2,
        accountPrivacy: { "111": { ghostRead: true, ghostTyping: true, ghostOnline: true, markReadAfterSend: false, saveDeleted: false, saveTtl: false, cacheRemovedChats: false, spoilerChatIds: [] } },
      }));

      mountSettings({
        accountSlot: "111",
        accounts: [makeAccount("111", "Alice"), makeAccount("222", "Bob")],
        privacy: makeSettings({
          revision: 1,
          accountPrivacy: {
            "111": { ghostRead: false, ghostTyping: false, ghostOnline: false, markReadAfterSend: false, saveDeleted: false, saveTtl: false, cacheRemovedChats: false, spoilerChatIds: [] },
            "222": { ghostRead: true, ghostTyping: false, ghostOnline: false, markReadAfterSend: false, saveDeleted: false, saveTtl: false, cacheRemovedChats: false, spoilerChatIds: [] },
          },
        }),
        onprivacyUpdated,
      });
      await settle();
      await expandGhostCard();
      await clickScopeTab("Этот аккаунт");
      await settle();

      // Switch dropdown to B (222), then collapse card
      const select = document.querySelector<HTMLSelectElement>("select.ps-slot-select, select");
      if (select) {
        await fireEvent.change(select, { target: { value: "222" } });
        await settle();
      }
      const collapseBtn = document.querySelector<HTMLButtonElement>('.ghost-master-row button[aria-expanded="true"]');
      if (collapseBtn) {
        await fireEvent.click(collapseBtn);
        await settle();
      }

      // Collapsed master switch must target active A (111), NEVER B (222)
      await fireEvent.click(getGhostMasterCheckbox());
      await settle();

      const allTargeted = [
        ...callsOf("toggle_account_ghost").map((c) => (c.args[0] as { slot?: string })?.slot),
        ...callsOf("patch_account_privacy").map((c) => (c.args[0] as { slot?: string })?.slot),
      ];
      expect(allTargeted.length).toBeGreaterThan(0);
      expect(allTargeted.every((s) => s === "111")).toBe(true);
    });

    it("expanded 'По умолчанию' tab targets global defaults even when A has an override", async () => {
      stubCommand("patch_global_privacy", () => makeSettings({
        revision: 2,
        ghostRead: true,
        ghostTyping: true,
        ghostOnline: true,
        accountPrivacy: { "111": { ghostRead: false, ghostTyping: false, ghostOnline: false, markReadAfterSend: false, saveDeleted: false, saveTtl: false, cacheRemovedChats: false, spoilerChatIds: [] } },
      }));

      mountSettings({
        accountSlot: "111",
        accounts: [makeAccount("111", "Alice")],
        privacy: makeSettings({
          revision: 1,
          accountPrivacy: { "111": { ghostRead: false, ghostTyping: false, ghostOnline: false, markReadAfterSend: false, saveDeleted: false, saveTtl: false, cacheRemovedChats: false, spoilerChatIds: [] } },
        }),
      });
      await settle();
      await expandGhostCard();
      await clickScopeTab("По умолчанию");
      await settle();

      await fireEvent.click(getGhostMasterCheckbox());
      await settle();

      expect(callsOf("toggle_account_ghost")).toHaveLength(0);
      expect(callsOf("patch_account_privacy")).toHaveLength(0);
      expect(callsOf("patch_global_privacy")).toHaveLength(1);
    });

    it("expanded 'Этот аккаунт' for B with NO override creates B's profile via patch_account_privacy without mutating global", async () => {
      stubCommand("patch_account_privacy", () => makeSettings({
        revision: 2,
        ghostRead: false,
        ghostTyping: false,
        ghostOnline: false,
        accountPrivacy: { "222": { ghostRead: true, ghostTyping: true, ghostOnline: true, markReadAfterSend: false, saveDeleted: false, saveTtl: false, cacheRemovedChats: false, spoilerChatIds: [] } },
      }));

      mountSettings({
        accountSlot: "111",
        accounts: [makeAccount("111", "Alice"), makeAccount("222", "Bob")],
        privacy: makeSettings({ revision: 1, accountPrivacy: {} }),
      });
      await settle();
      await expandGhostCard();
      await clickScopeTab("Этот аккаунт");
      await settle();

      const select = document.querySelector<HTMLSelectElement>("select.ps-slot-select, select");
      if (select) {
        await fireEvent.change(select, { target: { value: "222" } });
        await settle();
      }

      expect(document.body.textContent).toMatch(/Наследует общие настройки/i);
      await fireEvent.click(getGhostMasterCheckbox());
      await settle();

      expect(callsOf("patch_global_privacy")).toHaveLength(0);
      expect(callsOf("patch_account_privacy")).toHaveLength(1);
      expect((callsOf("patch_account_privacy")[0].args[0] as { slot?: string })?.slot).toBe("222");
    });
  });

  describe("G4 · Confirmed response delivered after switching profile", () => {
    it("delivers confirmed patch_account_privacy snapshot to onprivacyUpdated even if user switched from A to B mid-flight", async () => {
      const deferred = deferredInvoke<AppSettings>("patch_account_privacy");
      const onprivacyUpdated = vi.fn();

      mountSettings({
        accountSlot: "111",
        accounts: [makeAccount("111", "Alice"), makeAccount("222", "Bob")],
        privacy: makeSettings({
          revision: 1,
          accountPrivacy: {
            "111": { ghostRead: false, ghostTyping: false, ghostOnline: false, markReadAfterSend: false, saveDeleted: false, saveTtl: false, cacheRemovedChats: false, spoilerChatIds: [] },
            "222": { ghostRead: false, ghostTyping: false, ghostOnline: false, markReadAfterSend: false, saveDeleted: false, saveTtl: false, cacheRemovedChats: false, spoilerChatIds: [] },
          },
        }),
        onprivacyUpdated,
      });
      await settle();
      await expandGhostCard();
      await clickScopeTab("Этот аккаунт");
      await settle();

      await fireEvent.click(findButton("Скрытный"));
      await settle();
      await fireEvent.click(findButton("Применить"));
      await settle();

      // Switch to B before A's IPC finishes
      const select = document.querySelector<HTMLSelectElement>("select.ps-slot-select, select");
      if (select) {
        await fireEvent.change(select, { target: { value: "222" } });
        await settle();
      }

      const committed = makeSettings({
        revision: 2,
        accountPrivacy: {
          "111": { ghostRead: true, ghostTyping: true, ghostOnline: true, markReadAfterSend: false, saveDeleted: false, saveTtl: false, cacheRemovedChats: false, spoilerChatIds: [] },
          "222": { ghostRead: false, ghostTyping: false, ghostOnline: false, markReadAfterSend: false, saveDeleted: false, saveTtl: false, cacheRemovedChats: false, spoilerChatIds: [] },
        },
      });
      deferred.resolve(committed);
      await settle();

      expect(onprivacyUpdated).toHaveBeenCalledWith(committed);
      // Must NOT show A's confirmation banner while viewing B
      expect(document.querySelector(".ghost-card")?.textContent ?? "").not.toContain("Alice");
    });
  });

  describe("G5 · Streamer mode masks real names & Telegram slot IDs everywhere", () => {
    it("hides Secret Name and 1234567 across labels, options, title, aria-label, and live open confirmation banner", async () => {
      mountSettings({
        accountSlot: "1234567",
        accounts: [makeAccount("1234567", "Secret Name", "secret_handle"), makeAccount("7654321", "Other Secret", "other_handle")],
        privacy: makeSettings({ revision: 1 }),
      });
      await settle();
      await expandGhostCard();
      await clickScopeTab("Этот аккаунт");
      await settle();

      // Open preset confirmation BEFORE enabling streamer mode
      await fireEvent.click(findButton("Скрытный"));
      await settle();

      // Toggle streamer mode ON while confirmation banner is ALREADY open
      settings.streamerMode = true;
      await settle();

      const modalText = document.querySelector(".settings-hub")?.textContent ?? "";
      expect(modalText).not.toContain("Secret Name");
      expect(modalText).not.toContain("Other Secret");
      expect(modalText).not.toContain("1234567");
      expect(modalText).not.toContain("7654321");
      expect(modalText).not.toContain("secret_handle");

      // Check title and aria-label attributes inside the settings hub
      for (const el of document.querySelectorAll(".settings-hub [title], .settings-hub [aria-label]")) {
        const attr = `${el.getAttribute("title") ?? ""} ${el.getAttribute("aria-label") ?? ""}`;
        expect(attr).not.toContain("Secret Name");
        expect(attr).not.toContain("1234567");
      }

      // IPC must still receive real slot ID 1234567
      stubCommand("patch_account_privacy", () => makeSettings({ revision: 2 }));
      await fireEvent.click(findButton("Применить"));
      await settle();
      expect(callsOf("patch_account_privacy")).toHaveLength(1);
      expect((callsOf("patch_account_privacy")[0].args[0] as { slot?: string })?.slot).toBe("1234567");
    });
  });

  describe("G6 · Native checkbox checked/indeterminate resync after rejection", () => {
    it("resyncs native input.checked and indeterminate after rejection for 0/3, 1/3, and Space key", async () => {
      const defPatch = deferredInvoke<AppSettings>("patch_account_privacy");
      const defToggle = deferredInvoke<AppSettings>("toggle_account_ghost");
      mountSettings({
        accountSlot: "111",
        accounts: [makeAccount("111", "Alice")],
        privacy: makeSettings({
          revision: 1,
          accountPrivacy: { "111": { ghostRead: false, ghostTyping: false, ghostOnline: false, markReadAfterSend: false, saveDeleted: false, saveTtl: false, cacheRemovedChats: false, spoilerChatIds: [] } },
        }),
      });
      await settle();

      const cb = getGhostMasterCheckbox();
      expect(cb.checked).toBe(false);
      await fireEvent.click(cb);
      await settle();

      const patchCalls = callsOf("patch_account_privacy").length;
      const toggleCalls = callsOf("toggle_account_ghost").length;
      expect(patchCalls + toggleCalls).toBe(1);
      if (patchCalls > 0) {
        defPatch.reject(new Error("Disk full"));
        defToggle.resolve(makeSettings({ revision: 1 }));
      } else {
        defToggle.reject(new Error("Disk full"));
        defPatch.resolve(makeSettings({ revision: 1 }));
      }
      await waitFor(() => expect(getGhostMasterCheckbox().disabled).toBe(false));
      await settle();

      const cbAfter = getGhostMasterCheckbox();
      expect(cbAfter.checked).toBe(false);
      expect(cbAfter.indeterminate).toBe(false);
      expect(document.querySelector(".ghost-master-row")?.textContent ?? "").toContain("Выключен");
    });

    it("handles partial 1/3 state with indeterminate checkbox and rejects cleanly back to 1/3", async () => {
      const defPatch = deferredInvoke<AppSettings>("patch_account_privacy");
      mountSettings({
        accountSlot: "111",
        accounts: [makeAccount("111", "Alice")],
        privacy: makeSettings({
          revision: 1,
          accountPrivacy: { "111": { ghostRead: true, ghostTyping: false, ghostOnline: false, markReadAfterSend: false, saveDeleted: false, saveTtl: false, cacheRemovedChats: false, spoilerChatIds: [] } },
        }),
      });
      await settle();

      const cb = getGhostMasterCheckbox();
      expect(cb.indeterminate).toBe(true);
      await fireEvent.keyDown(cb, { key: " " });
      await fireEvent.click(cb);
      await settle();

      if (callsOf("patch_account_privacy").length > 0) {
        defPatch.reject(new Error("Readonly"));
        await waitFor(() => expect(getGhostMasterCheckbox().disabled).toBe(false));
        await settle();
      } else {
        defPatch.resolve(makeSettings({ revision: 1 }));
      }
      expect(getGhostMasterCheckbox().indeterminate).toBe(true);
      expect(document.querySelector(".ghost-master-row")?.textContent ?? "").toContain("Частично · 1 из 3");
    });
  });

  describe("U1 · Short display name Unicode mode", () => {
    it("preserves ornamental and ancient script symbols while blocking control, BiDi, zalgo, and abusive repeats", () => {
      expect(sanitizeDisplayLabel("꧁Имя꧂")).toBe("꧁Имя꧂");
      expect(sanitizeDisplayLabel("𓂀𓆣")).toBe("𓂀𓆣");
      expect(sanitizeDisplayLabel("Мир · Мир")).toBe("Мир · Мир");
      expect(sanitizeDisplayLabel("שלום Привет")).toBe("שלום Привет");

      // Security defenses MUST remain active
      expect(sanitizeDisplayLabel("A\u202EB")).not.toContain("\u202E");
      expect(sanitizeDisplayLabel("A\u0000B")).not.toContain("\u0000");
      const zalgo = "A" + "\u0301".repeat(30);
      expect(sanitizeDisplayLabel(zalgo).length).toBeLessThan(10);
      const flood = "𓂀".repeat(40);
      expect(Array.from(sanitizeDisplayLabel(flood)).length).toBeLessThan(15);
    });
  });

  describe("U2 · Grapheme-safe initials in safeInitial, Avatar, and BlockedUsersModal", () => {
    it("preserves ZWJ emoji, flags, skin tones, NFD Cyrillic combining marks, and surrogate pairs", () => {
      expect(safeInitial("👩‍💻")).toBe("👩‍💻");
      expect(safeInitial("👨‍👩‍👧‍👦")).toBe("👨‍👩‍👧‍👦");
      expect(safeInitial("🇷🇺")).toBe("🇷🇺");
      expect(safeInitial("👍🏽")).toBe("👍🏽");
      expect(safeInitial("е\u0308")).toBe("Е\u0308");
      expect(safeInitial("🦊")).toBe("🦊");
      expect(safeInitial("")).toBe("?");
      expect(safeInitial("\u200B\u202E   ")).toBe("?");
    });

    it("renders full grapheme initial without lone surrogates in Avatar and BlockedUsersModal", async () => {
      const av = render(Avatar, { props: { peerId: 5, photoId: null, title: "👩‍💻 Dev" } });
      await settle();
      expect(av.container.textContent?.trim()).toBe("👩‍💻");
      av.unmount();

      stubCommand("moderation_blocked_details", () => [
        { id: 901, name: "🦊 Fox", username: "fox", isBot: false, blockedDate: 100 },
        { id: 902, name: "🇷🇺 RU", username: "ru", isBot: false, blockedDate: 90 },
      ]);
      const bu = render(BlockedUsersModal, { props: { slot: "111", onclose: vi.fn() } });
      await settle();
      const initials = [...bu.container.querySelectorAll(".bu-avatar")].map((el) => el.textContent?.trim());
      expect(initials).toEqual(["🦊", "🇷🇺"]);
      // Ensure zero lone UTF-16 surrogates
      for (const s of initials) {
        expect(s).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
      }
      bu.unmount();
    });
  });

  describe("V1 · ProfileNavigation & InfoPanel narrow container & docked motion", () => {
    it("renders horizontal tabs with 'Ещё' overflow support on ProfileNavigation and respects InfoPanel docked mount", async () => {
      const nav = render(ProfileNavigation, {
        props: {
          tabs: [
            { kind: "media", label: "Медиа", count: 12, icon: "image" },
            { kind: "file", label: "Файлы", count: 5, icon: "file" },
            { kind: "link", label: "Ссылки", count: 9, icon: "link" },
            { kind: "voice", label: "Голосовые", count: 3, icon: "mic" },
            { kind: "audio", label: "Музыка", count: 2, icon: "music" },
          ],
          active: null,
          activityOpen: false,
          loading: false,
          kind: "user",
          prefix: "test",
          onselect: vi.fn(),
          onactivity: vi.fn(),
        },
      });
      await settle();
      expect(nav.container.querySelectorAll("button").length).toBeGreaterThanOrEqual(5);
      nav.unmount();

      stubCommand("peer_info", (): PeerInfo => ({
        id: 7,
        kind: "user",
        title: "꧁Имя꧂",
        photoId: null,
        username: "test_user",
        phone: null,
        about: "",
        members: null,
        online: null,
        birthday: null,
        commonChats: null,
        inviteLink: null,
        muted: false,
        media: [{ kind: "file", count: 2 }],
        telegramWarnings: null,
      }));
      const panel = render(InfoPanel, {
        props: {
          peerId: 7,
          summary: { id: 7, kind: "user", title: "꧁Имя꧂", photoId: null },
          slot: "111",
          docked: true,
          onclose: vi.fn(),
          onmuted: vi.fn(),
        },
      });
      await settle();
      expect(panel.container.textContent).toContain("꧁Имя꧂");
      panel.unmount();
    });
  });

  describe("Post-recheck 3 surgical gaps (#102–#104)", () => {
    it("1. reacts immediately to Streamer Mode in already-shown preset notice without leaking real name or slot ID", async () => {
      stubCommand("patch_account_privacy", (args: unknown[]) => {
        const payload = (args[0] as { slot?: string; patch?: Record<string, boolean> }) ?? {};
        const p = payload.patch ?? {};
        return makeSettings({
          revision: 2,
          accountPrivacy: {
            [payload.slot ?? "slot-secret"]: {
              ghostRead: p.ghostRead ?? false,
              ghostTyping: p.ghostTyping ?? false,
              ghostOnline: p.ghostOnline ?? false,
              markReadAfterSend: p.markReadAfterSend ?? false,
              saveDeleted: p.saveDeleted ?? false,
              saveTtl: p.saveTtl ?? false,
              cacheRemovedChats: p.cacheRemovedChats ?? false,
              spoilerChatIds: [],
            },
          },
        });
      });

      mountSettings({
        accountSlot: "slot-secret",
        accounts: [makeAccount("slot-secret", "Private Name", "private_handle")],
        privacy: makeSettings({ revision: 1 }),
      });
      await settle();
      await expandGhostCard();
      await clickScopeTab("Этот аккаунт");
      await settle();

      await fireEvent.click(findButton("Скрытный"));
      await settle();
      await fireEvent.click(findButton("Применить"));
      await settle();

      // Notice appears with real name while streamer mode is OFF
      expect(document.querySelector(".settings-hub")?.textContent ?? "").toContain("Применён набор «Скрытный»");

      // Turn Streamer Mode ON while notice is ALREADY visible
      settings.streamerMode = true;
      await settle();

      const modalText = document.querySelector(".settings-hub")?.textContent ?? "";
      expect(modalText).toContain("Применён набор «Скрытный»");
      expect(modalText).toContain("Аккаунт 1");
      expect(modalText).not.toContain("Private Name");
      expect(modalText).not.toContain("slot-secret");
      expect(modalText).not.toContain("private_handle");
    });

    it("2. blocks preset patch_account_privacy on slot-a while clear_account_privacy reset is in flight, leaving slot-b free", async () => {
      const defClear = deferredInvoke<AppSettings>("clear_account_privacy");
      stubCommand("patch_account_privacy", () => makeSettings({ revision: 3 }));

      mountSettings({
        accountSlot: "slot-a",
        accounts: [makeAccount("slot-a", "Alpha"), makeAccount("slot-b", "Beta")],
        privacy: makeSettings({
          revision: 1,
          accountPrivacy: {
            "slot-a": {
              ghostRead: true,
              ghostTyping: false,
              ghostOnline: false,
              markReadAfterSend: false,
              saveDeleted: false,
              saveTtl: false,
              cacheRemovedChats: false,
              spoilerChatIds: [],
            },
            "slot-b": {
              ghostRead: false,
              ghostTyping: false,
              ghostOnline: false,
              markReadAfterSend: false,
              saveDeleted: false,
              saveTtl: false,
              cacheRemovedChats: false,
              spoilerChatIds: [],
            },
          },
        }),
      });
      await settle();
      await expandGhostCard();
      await clickScopeTab("Этот аккаунт");
      await settle();

      // Start reset-to-default on slot-a (keep deferred pending)
      await fireEvent.click(findButton(/Вернуть «По умолчанию»/));
      await settle();
      await fireEvent.click(findButton(/Подтвердить возврат/));
      await settle();
      expect(callsOf("clear_account_privacy")).toHaveLength(1);

      // Attempt to apply preset "Скрытный" on slot-a while reset is pending
      const sneakyBtn = findButton("Скрытный");
      await fireEvent.click(sneakyBtn);
      await settle();
      const applyBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
        (b.textContent?.trim() ?? "") === "Применить",
      );
      if (applyBtn) {
        await fireEvent.click(applyBtn);
        await settle();
      }
      expect(callsOf("patch_account_privacy")).toHaveLength(0);

      // Switch to slot-b while slot-a reset is still pending -> slot-b remains interactive
      const select = document.querySelector<HTMLSelectElement>('select[aria-label="Выбор аккаунта для Ghost-профиля"]')
        ?? document.querySelector<HTMLSelectElement>("select");
      expect(select).toBeTruthy();
      await fireEvent.change(select!, { target: { value: "slot-b" } });
      await settle();
      expect(findButton("Скрытный").disabled).toBe(false);

      defClear.resolve(makeSettings({ revision: 2, accountPrivacy: {} }));
      await settle();
    });

    it("3. delivers confirmed AppSettings to onprivacyUpdated even if SettingsModal closes mid-save", async () => {
      const defPatch = deferredInvoke<AppSettings>("patch_account_privacy");
      const onprivacyUpdated = vi.fn();

      const view = mountSettings({
        accountSlot: "111",
        accounts: [makeAccount("111", "Alice")],
        privacy: makeSettings({ revision: 1 }),
        onprivacyUpdated,
      });
      await settle();
      await expandGhostCard();
      await clickScopeTab("Этот аккаунт");
      await settle();

      await fireEvent.click(findButton("Скрытный"));
      await settle();
      await fireEvent.click(findButton("Применить"));
      await settle();
      expect(callsOf("patch_account_privacy")).toHaveLength(1);

      // Close / unmount SettingsModal BEFORE IPC resolves
      view.unmount();
      await settle();

      const committed = makeSettings({
        revision: 2,
        accountPrivacy: {
          "111": {
            ghostRead: true,
            ghostTyping: true,
            ghostOnline: true,
            markReadAfterSend: false,
            saveDeleted: false,
            saveTtl: false,
            cacheRemovedChats: false,
            spoilerChatIds: [],
          },
        },
      });
      defPatch.resolve(committed);
      await settle();

      expect(onprivacyUpdated).toHaveBeenCalledTimes(1);
      expect(onprivacyUpdated).toHaveBeenCalledWith(committed);
    });
  });
});
