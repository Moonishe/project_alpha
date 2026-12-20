import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import { activateAccount, api, type Folder, type PeerStoryGroup } from "../ipc";
import {
  _resetPasscodeBackendCacheForTest,
  syncPasscodeWithBackend,
  verifyPasscodeDetailed,
} from "../passcode";
import {
  _flushP2pVaultChainForTest,
  _resetP2pVaultStateForTest,
  clearP2pKeysForSlot,
  hasPeerKey,
  hydrateP2pKeysFromVault,
} from "../p2pCrypto";
import { clearSlotWebDataAsync } from "../slotWipe";
import {
  _flushSettingsSecretsForTest,
  _resetSettingsSecretsForTest,
  COMMAND_OVERRIDES_PENDING_KEY,
  hydrateSettingsSecretsFromVault,
  editGroqKey,
  groqKeyVaultState,
  loadSettings,
  retryGroqKeyVaultSave,
  saveCommandOverrides,
  saveSettings,
  settings,
} from "../settings.svelte";
import { overlayAboveDrawerOpen } from "../overlay";
import { FOLDER_ICON_PRESETS, folderIcon } from "../folderIcons";
import { hasSeenWelcome, markWelcomeSeen } from "../welcome";
import { applyTheme, savedTheme } from "../theme";
import { makeSettings } from "../test-setup/fixtures";
import ThemeGlyph from "../ThemeGlyph.svelte";
import PillStack from "../PillStack.svelte";
import StoriesViewerModal from "../StoriesViewerModal.svelte";
import InstantViewModal from "../InstantViewModal.svelte";
import QrProfileModal from "../QrProfileModal.svelte";
import NetworkSettingsSection from "../NetworkSettingsSection.svelte";
import DialogList from "../../views/DialogList.svelte";

function setTauriRuntime(enabled: boolean) {
  const w = window as unknown as Record<string, unknown>;
  if (enabled) {
    w.__TAURI_INTERNALS__ = {
      convertFileSrc: (path: string, protocol = "asset") =>
        `http://${protocol}.localhost/${encodeURIComponent(path)}`,
    };
  } else {
    delete w.__TAURI_INTERNALS__;
  }
}

function makeFolder(overrides: Partial<Folder> = {}): Folder {
  return {
    id: 1,
    title: "Test",
    emoticon: null,
    contacts: false,
    nonContacts: false,
    groups: false,
    channels: false,
    bots: false,
    excludeMuted: false,
    excludeRead: false,
    excludeArchived: false,
    pinnedPeers: [],
    includedPeers: [],
    excludedPeers: [],
    ...overrides,
  } as unknown as Folder;
}

function makeStoryGroup(peerId: number, title: string, storyId = 10): PeerStoryGroup {
  return {
    peerId,
    title,
    username: title.toLowerCase(),
    maxReadId: 0,
    unreadCount: 1,
    items: [
      {
        id: storyId,
        peerId,
        date: 1_700_000_000,
        expireDate: 1_700_086_400,
        caption: `Story by ${title}`,
        kind: "photo",
        duration: 0,
        pinned: false,
        closeFriends: false,
        noforwards: false,
        out: false,
        viewsCount: 3,
      },
    ],
  };
}

describe("uncommitted audit regression & coverage suite", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    cleanup();
    document.body.innerHTML = "";
    delete document.documentElement.dataset.eco;
    localStorage.clear();
    setTauriRuntime(false);
    _resetPasscodeBackendCacheForTest();
    _resetSettingsSecretsForTest();
    _resetP2pVaultStateForTest();
  });

  afterEach(() => {
    cleanup();
    setTauriRuntime(false);
    vi.restoreAllMocks();
  });

  it("passcode: fails closed on cold-start IPC failure instead of falling back to empty localStorage", async () => {
    setTauriRuntime(true);
    vi.spyOn(api, "appPasscodeStatus").mockRejectedValue(new Error("ipc down"));
    const st = await syncPasscodeWithBackend();
    expect(st.enabled).toBe(true);
    expect(st.corrupt).toBe(true);
    expect(st.unavailable).toBe(true);

    vi.spyOn(api, "appPasscodeVerify").mockRejectedValue(new Error("ipc down"));
    const verify = await verifyPasscodeDetailed("1234");
    expect(verify.outcome).toBe("wrong");
  });

  it("passcode: fails closed when Rust store is empty but legacy localStorage passcode is corrupt", async () => {
    setTauriRuntime(true);
    localStorage.setItem("project_alpha.passcode.v1", "{corrupt-json");
    vi.spyOn(api, "appPasscodeStatus").mockResolvedValue({
      enabled: false,
      hasPanicCode: false,
      autoLockMinutes: 0,
      failedAttempts: 0,
      cooldownRemainingSec: 0,
      corrupt: false,
    });
    const st = await syncPasscodeWithBackend();
    expect(st.enabled).toBe(true);
    expect(st.corrupt).toBe(true);
  });

  it("preserves an explicit edit made during the initial vault read", async () => {
    setTauriRuntime(true);
    let resolve!: (value: string) => void;
    const pending = new Promise<string>((done) => { resolve = done; });
    const read = vi.spyOn(api, "secretGet").mockReturnValue(pending);
    const set = vi.spyOn(api, "secretSet").mockResolvedValue(undefined);
    const hydration = hydrateSettingsSecretsFromVault();
    await waitFor(() => expect(read).toHaveBeenCalled());
    editGroqKey("fixture-new");
    resolve("fixture-stale");
    await hydration;
    await _flushSettingsSecretsForTest();
    expect(settings.groqApiKey).toBe("fixture-new");
    expect(set).toHaveBeenCalledExactlyOnceWith("groq_api_key", "fixture-new");
    expect(localStorage.getItem("project_alpha.settings")).not.toContain("fixture-");
  });

  it("keeps the existing legacy record until migration succeeds", async () => {
    setTauriRuntime(true);
    settings.groqApiKey = "fixture-legacy";
    const original = JSON.stringify({ groqApiKey: settings.groqApiKey });
    localStorage.setItem("project_alpha.settings", original);
    vi.spyOn(api, "secretGet").mockResolvedValue(null);
    const set = vi.spyOn(api, "secretSet").mockRejectedValueOnce(new Error("vault unavailable")).mockResolvedValue(undefined);
    await hydrateSettingsSecretsFromVault();
    saveSettings();
    expect(localStorage.getItem("project_alpha.settings")).toBe(original);
    await hydrateSettingsSecretsFromVault();
    expect(set).toHaveBeenCalledWith("groq_api_key", "fixture-legacy");
    expect(localStorage.getItem("project_alpha.settings")).not.toContain("fixture-legacy");
  });

  it("persists commandOverrides in a secret-free pending key while legacy groqApiKey migration is deferred", async () => {
    setTauriRuntime(true);
    const prevOverrides = settings.commandOverrides;
    const prevMigrated = settings.commandOverridesMigrated;
    try {
      settings.groqApiKey = "fixture-legacy-pending";
      settings.commandOverrides = {};
      settings.commandOverridesMigrated = false;
      const original = JSON.stringify({ groqApiKey: settings.groqApiKey });
      localStorage.setItem("project_alpha.settings", original);
      vi.spyOn(api, "secretGet").mockResolvedValue(null);
      const set = vi
        .spyOn(api, "secretSet")
        .mockRejectedValueOnce(new Error("vault unavailable"))
        .mockResolvedValue(undefined);

      await hydrateSettingsSecretsFromVault();

      const nextOverrides = { "message.reply": null };
      saveCommandOverrides(nextOverrides);

      // Main legacy record stays untouched until vault migration succeeds.
      expect(localStorage.getItem("project_alpha.settings")).toBe(original);

      // Pending overlay stores only commandOverrides metadata, never groqApiKey.
      const pendingRaw = localStorage.getItem(COMMAND_OVERRIDES_PENDING_KEY);
      expect(pendingRaw).not.toBeNull();
      expect(pendingRaw).not.toContain("fixture-legacy-pending");
      expect(pendingRaw).not.toContain("groqApiKey");

      // Simulated restart via loadSettings() recovers the deferred overrides.
      const reloaded = loadSettings();
      expect(reloaded.commandOverrides).toEqual(nextOverrides);
      expect(reloaded.commandOverridesMigrated).toBe(true);

      // Once vault migration succeeds, overrides are folded into the main key and pending key is cleaned up.
      await hydrateSettingsSecretsFromVault();
      expect(set).toHaveBeenCalledWith("groq_api_key", "fixture-legacy-pending");
      expect(localStorage.getItem(COMMAND_OVERRIDES_PENDING_KEY)).toBeNull();
      const migrated = JSON.parse(localStorage.getItem("project_alpha.settings") ?? "{}");
      expect(migrated.groqApiKey).toBeUndefined();
      expect(migrated.commandOverrides).toEqual(nextOverrides);
      expect(migrated.commandOverridesMigrated).toBe(true);
    } finally {
      settings.commandOverrides = prevOverrides;
      settings.commandOverridesMigrated = prevMigrated;
    }
  });

  it("prefers an existing vault value even if a preference is saved during startup", async () => {
    setTauriRuntime(true);
    settings.groqApiKey = "fixture-old";
    localStorage.setItem("project_alpha.settings", JSON.stringify({ groqApiKey: settings.groqApiKey }));
    const set = vi.spyOn(api, "secretSet").mockResolvedValue(undefined);
    vi.spyOn(api, "secretGet").mockResolvedValue("fixture-current");
    saveSettings();
    await hydrateSettingsSecretsFromVault();
    expect(set).not.toHaveBeenCalled();
    expect(settings.groqApiKey).toBe("fixture-current");
    expect(localStorage.getItem("project_alpha.settings")).not.toContain("fixture-");
  });

  it("settings: pre-hydration saveSettings never wipes groq_api_key from DPAPI vault", async () => {
    setTauriRuntime(true);
    settings.groqApiKey = "";
    const delSpy = vi.spyOn(api, "secretDelete").mockResolvedValue(true);
    const setSpy = vi.spyOn(api, "secretSet").mockResolvedValue(undefined);
    const getSpy = vi.spyOn(api, "secretGet").mockResolvedValue("gsk_saved_secret");

    // Unrelated save before hydration must NOT delete groq_api_key.
    saveSettings();
    await _flushSettingsSecretsForTest();
    expect(delSpy).not.toHaveBeenCalled();

    // Hydrate loads the vaulted key.
    await hydrateSettingsSecretsFromVault();
    expect(getSpy).toHaveBeenCalledWith("groq_api_key");
    expect(settings.groqApiKey).toBe("gsk_saved_secret");
    expect(delSpy).not.toHaveBeenCalled();
    expect(setSpy).not.toHaveBeenCalled();

    // Failed secretDelete must allow retry on subsequent saveSettings().
    delSpy.mockRejectedValueOnce(new Error("disk busy"));
    settings.groqApiKey = "";
    saveSettings();
    await _flushSettingsSecretsForTest();
    expect(delSpy).toHaveBeenCalledTimes(1);

    saveSettings();
    await _flushSettingsSecretsForTest();
    expect(delSpy).toHaveBeenCalledTimes(2);
    expect(delSpy).toHaveBeenLastCalledWith("groq_api_key");

    // Failed secretSet must also allow retry on subsequent saveSettings().
    setSpy.mockRejectedValueOnce(new Error("disk busy"));
    settings.groqApiKey = "gsk_retry_ok";
    saveSettings();
    await _flushSettingsSecretsForTest();
    expect(setSpy).toHaveBeenCalledTimes(1);

    saveSettings();
    await _flushSettingsSecretsForTest();
    expect(setSpy).toHaveBeenCalledTimes(2);
    expect(setSpy).toHaveBeenLastCalledWith("groq_api_key", "gsk_retry_ok");

    // Explicit editGroqKey surfaces vault failure in groqKeyVaultState and supports explicit retry.
    setSpy.mockRejectedValueOnce(new Error("dpapi locked"));
    expect(await editGroqKey("gsk_explicit_new")).toBe(false);
    expect(groqKeyVaultState.error).toContain("dpapi locked");
    expect(await retryGroqKeyVaultSave()).toBe(true);
    expect(groqKeyVaultState.error).toBeNull();

    delSpy.mockRejectedValueOnce(new Error("dpapi busy"));
    expect(await editGroqKey("")).toBe(false);
    expect(groqKeyVaultState.error).toContain("dpapi busy");
    expect(await retryGroqKeyVaultSave()).toBe(true);
    expect(groqKeyVaultState.error).toBeNull();
  });

  it("p2pCrypto: back-to-back slot wipes both delete from vault, stale hydration does not resurrect keys, and read error still deletes", async () => {
    setTauriRuntime(true);
    const delSpy = vi.spyOn(api, "secretDelete").mockResolvedValue(true);
    let resolveGet: ((val: string | null) => void) | null = null;
    vi.spyOn(api, "secretGet").mockImplementation(
      () => new Promise<string | null>((r) => { resolveGet = r; }),
    );

    const fakeRecord = {
      "42:7": {
        ownPrivJwk: { kty: "EC", crv: "P-256", d: "abc" },
        ownPubSpki: "pubA",
        peerPubSpki: "pubB",
        createdAt: 1,
      },
    };

    // Start hydration, then wipe BOTH slot 42 and slot 99 back-to-back before secretGet resolves.
    const hydPromise = hydrateP2pKeysFromVault("42");
    await waitFor(() => expect(resolveGet).not.toBeNull());
    clearP2pKeysForSlot("42");
    clearP2pKeysForSlot("99");
    resolveGet!(JSON.stringify(fakeRecord));
    await hydPromise;
    await _flushP2pVaultChainForTest();

    expect(delSpy).toHaveBeenCalledWith("slot:42:p2p");
    expect(delSpy).toHaveBeenCalledWith("slot:99:p2p");
    expect(hasPeerKey("42", 7)).toBe(false);

    // Even when localStorage.getItem throws (`storageReadFailed`), vault deletion is still queued.
    delSpy.mockClear();
    const getSpy = vi.spyOn(localStorage, "getItem").mockImplementation(() => {
      throw new Error("storage unreadable");
    });
    try {
      expect(clearP2pKeysForSlot("55")).toBe(false);
    } finally {
      getSpy.mockRestore();
    }
    await _flushP2pVaultChainForTest();
    expect(delSpy).toHaveBeenCalledWith("slot:55:p2p");
  });

  it("slotWipe: clearSlotWebDataAsync awaits secretWipeSlot and returns false on vault failure", async () => {
    setTauriRuntime(true);
    vi.spyOn(api, "secretDelete").mockResolvedValue(true);
    const wipeFail = vi.spyOn(api, "secretWipeSlot").mockRejectedValue(new Error("io"));
    expect(await clearSlotWebDataAsync("77")).toBe(false);
    expect(wipeFail).toHaveBeenCalledWith("77");

    wipeFail.mockResolvedValueOnce(1);
    expect(await clearSlotWebDataAsync("77")).toBe(true);
  });

  it("overlay: stacked modals have strict order (no mutual Escape deadlock) and lock-overlay wins", () => {
    const first = document.createElement("div");
    first.className = "iv-modal";
    const second = document.createElement("div");
    second.className = "qr-profile-modal";
    document.body.append(first, second);

    // Later modal in DOM owns Escape; earlier yields — never both true!
    expect(overlayAboveDrawerOpen(first)).toBe(true);
    expect(overlayAboveDrawerOpen(second)).toBe(false);

    // Explicit z-index overrides DOM order.
    first.style.zIndex = "90";
    second.style.zIndex = "50";
    expect(overlayAboveDrawerOpen(first)).toBe(false);
    expect(overlayAboveDrawerOpen(second)).toBe(true);

    // Security lock-overlay always takes precedence even when earlier in DOM.
    const lock = document.createElement("div");
    lock.className = "lock-overlay";
    document.body.prepend(lock);
    expect(overlayAboveDrawerOpen(first)).toBe(true);
    expect(overlayAboveDrawerOpen(second)).toBe(true);
    expect(overlayAboveDrawerOpen(lock)).toBe(false);
  });

  it("StoriesViewerModal: enforces per-peer confirmation, resets pause on nav, handles late groups and img onerror", async () => {
    setTauriRuntime(true);
    vi.spyOn(api, "storyMedia").mockResolvedValue("/tmp/story.jpg");
    const readSpy = vi.spyOn(api, "storiesMarkRead").mockResolvedValue(true);
    const g1 = makeStoryGroup(10, "Alice", 1);
    const g2 = makeStoryGroup(20, "Bob", 2);

    // Start with empty groups, then populate — must land on initialPeerId=20 (Bob), not 0 (Alice).
    const view = render(StoriesViewerModal, {
      props: {
        groups: [],
        initialPeerId: 20,
        slot: "1",
        ghostStories: false,
        warnWithoutGhost: true,
        onclose: vi.fn(),
      },
    });
    await view.rerender({
      groups: [g1, g2],
      initialPeerId: 20,
      slot: "1",
      ghostStories: false,
      warnWithoutGhost: true,
      onclose: vi.fn(),
    });
    expect(view.getByText(/«Bob»/)).toBeTruthy();
    view.unmount();

    // Per-peer confirm + paused reset on next + image onerror fallback.
    const view2 = render(StoriesViewerModal, {
      props: {
        groups: [g1, g2],
        initialPeerId: 10,
        slot: "1",
        ghostStories: false,
        warnWithoutGhost: true,
        onclose: vi.fn(),
      },
    });
    await fireEvent.click(view2.getByRole("button", { name: "Смотреть" }));

    // Pause Alice's story, then trigger image load failure (failed media must not send a public read receipt).
    await fireEvent.click(view2.getByRole("button", { name: "Пауза" }));
    expect(view2.getByRole("button", { name: "Продолжить" })).toBeTruthy();

    const img = await waitFor(() => {
      const node = view2.container.querySelector("img.stories-media");
      expect(node).not.toBeNull();
      return node as HTMLImageElement;
    });
    await fireEvent.error(img);
    expect(await view2.findByText(/Не удалось загрузить изображение Story/i)).toBeTruthy();
    expect(readSpy).not.toHaveBeenCalled();

    // Advance to Bob: must prompt confirmation again and NOT auto-send read receipt for Bob!
    await fireEvent.click(view2.getByRole("button", { name: "Следующая Story" }));
    expect(view2.getByText(/«Bob»/)).toBeTruthy();
    expect(readSpy).not.toHaveBeenCalled();

    // Confirm Bob: pause must have reset to false ("Пауза" button shown), and receipt fires after img onload.
    await fireEvent.click(view2.getByRole("button", { name: "Смотреть" }));
    const bobImg = await waitFor(() => {
      const node = view2.container.querySelector("img.stories-media");
      expect(node).not.toBeNull();
      return node as HTMLImageElement;
    });
    await fireEvent.load(bobImg);
    await waitFor(() => expect(readSpy).toHaveBeenCalledWith(20, 2, "1"));
    expect(view2.getByRole("button", { name: "Пауза" })).toBeTruthy();
  });

  it("QrProfileModal: radiogroup has tabindex=-1, supports ArrowRight/ArrowUp, ignores Ctrl+Arrow, attaches <a> for download", async () => {
    const qrSpy = vi
      .spyOn(api, "renderUsernameQr")
      .mockResolvedValue('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:qr-test");
    URL.revokeObjectURL = vi.fn();
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      expect(document.body.contains(this)).toBe(true);
    });
    try {
      const { getByRole } = render(QrProfileModal, {
        props: { username: "alpha", onclose: vi.fn() },
      });
      await waitFor(() => expect(qrSpy).toHaveBeenCalled());
      const rg = getByRole("radiogroup");
      expect(rg.getAttribute("tabindex")).toBe("-1");

      const callsBefore = qrSpy.mock.calls.length;
      await fireEvent.keyDown(rg, { key: "ArrowRight", ctrlKey: true });
      await tick();
      expect(qrSpy.mock.calls.length).toBe(callsBefore);

      await fireEvent.keyDown(rg, { key: "ArrowRight" });
      await waitFor(() => expect(qrSpy.mock.calls.length).toBeGreaterThan(callsBefore));

      await fireEvent.click(getByRole("button", { name: /Сохранить SVG/i }));
      expect(clickSpy).toHaveBeenCalledTimes(1);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it("InstantViewModal: copies text for inline button with kind='copy'", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    vi.spyOn(api, "loadInstantView").mockResolvedValue({
      url: "https://example.org/iv",
      displayUrl: "example.org/iv",
      siteName: "Example",
      title: "IV Test",
      description: null,
      author: null,
      views: 5,
      content: {
        rtl: false,
        blocks: [
          {
            kind: "buttons",
            buttons: [{ kind: "copy", data: "PROMO-42", text: "Copy code" }],
          },
        ],
      },
    });
    const { findByRole } = render(InstantViewModal, {
      props: { url: "https://example.org/iv", slot: "1", onclose: vi.fn(), onlink: vi.fn() },
    });
    const btn = await findByRole("button", { name: "Copy code" });
    await fireEvent.click(btn);
    expect(writeText).toHaveBeenCalledWith("PROMO-42");
  });

  it("NetworkSettingsSection: switching proxy -> ws disables proxyEnabled and vpnBypassed shows matching description", async () => {
    const state = makeSettings({
      proxyEnabled: true,
      tgWsProxyEnabled: false,
      tgWsProxyDcMap: "",
    });
    const wsSpy = vi.spyOn(api, "netSetTgWsProxy").mockImplementation(async (enabled, dcMap) => {
      state.tgWsProxyEnabled = enabled;
      state.tgWsProxyDcMap = dcMap;
      return { ...state };
    });
    const proxySpy = vi.spyOn(api, "netSetProxyEnabled").mockImplementation(async (enabled) => {
      state.proxyEnabled = enabled;
      return { ...state };
    });
    vi.spyOn(api, "netStatus").mockResolvedValue({
      route: "direct",
      activeProxyId: null,
      activeProxyLabel: null,
      vpnDetected: true,
      vpnBypassed: true,
      vpnReason: "tun0",
      mediaRoute: "direct",
      wsRouteActive: false,
      wsTunnels: 0,
      wsDc: null,
      wsLastError: null,
      wsFallbackIp: false,
      wsLastOkAt: null,
      wsResponses: 0,
    } as unknown as Awaited<ReturnType<typeof api.netStatus>>);

    const { getByRole, findByText } = render(NetworkSettingsSection, {
      props: { privacy: { ...state } },
    });
    expect(await findByText(/Обнаружен активный системный VPN/i)).toBeTruthy();

    const wsTab = getByRole("radio", { name: /WS-обход/i });
    await fireEvent.click(wsTab);
    await waitFor(() => {
      expect(wsSpy).toHaveBeenCalledWith(true, "");
      expect(proxySpy).toHaveBeenCalledWith(false);
    });
  });

  it("DialogList: renders .voice-unread-dot for backend '[voice]' and '[round]' tokens", () => {
    const { container } = render(DialogList, {
      props: {
        slot: "1",
        dialogs: [
          {
            id: 1,
            title: "Voice Sender",
            kind: "user",
            unread: 1,
            unreadMentions: 0,
            muted: false,
            pinned: false,
            archived: false,
            verified: false,
            scam: false,
            fake: false,
            bot: false,
            forum: false,
            lastText: "[voice]",
            lastDate: 1_700_000_000,
            lastId: 10,
            lastOutgoing: false,
            readOutbox: 0,
            readInbox: 9,
            hasPhoto: false,
            username: null,
            ghostRead: false,
            localPinned: false,
          } as never,
          {
            id: 2,
            title: "Round Sender",
            kind: "user",
            unread: 2,
            unreadMentions: 0,
            muted: false,
            pinned: false,
            archived: false,
            verified: false,
            scam: false,
            fake: false,
            bot: false,
            forum: false,
            lastText: "[round]",
            lastDate: 1_700_000_000,
            lastId: 11,
            lastOutgoing: false,
            readOutbox: 0,
            readInbox: 9,
            hasPhoto: false,
            username: null,
            ghostRead: false,
            localPinned: false,
          } as never,
          {
            id: 3,
            title: "Outgoing Voice",
            kind: "user",
            unread: 1,
            unreadMentions: 0,
            muted: false,
            pinned: false,
            archived: false,
            verified: false,
            scam: false,
            fake: false,
            bot: false,
            forum: false,
            lastText: "[voice]",
            lastDate: 1_700_000_000,
            lastId: 12,
            lastOutgoing: true,
            readOutbox: 0,
            readInbox: 9,
            hasPhoto: false,
            username: null,
            ghostRead: false,
            localPinned: false,
          } as never,
        ],
        activeId: null,
        loading: false,
        loadingMore: false,
        hasMore: false,
        drafts: {},
        folders: [],
        folderId: null,
        onselect: vi.fn(),
        onmore: vi.fn(),
        onfolder: vi.fn(),
        onopenmenu: vi.fn(),
      } as never,
    });
    expect(container.querySelectorAll(".voice-unread-dot")).toHaveLength(2);
  });

  it("folderIcons: resolves presets, returns null for unknown emoji, and preserves fallback precedence", () => {
    for (const preset of FOLDER_ICON_PRESETS) {
      expect(folderIcon(makeFolder({ emoticon: preset.emoji }))).toBe(preset.icon);
    }
    expect(folderIcon(makeFolder({ emoticon: "🦊" }))).toBeNull();
    expect(folderIcon(makeFolder({ excludeRead: true, channels: true }))).toBe("inbox");
    expect(folderIcon(makeFolder({ groups: true, channels: true }))).toBe("folder");
    expect(folderIcon(makeFolder({ bots: true, contacts: true }))).toBe("folder");
    expect(folderIcon(makeFolder({ channels: true }))).toBe("broadcast");
    expect(folderIcon(makeFolder({ contacts: true }))).toBe("user");
    expect(folderIcon(makeFolder({ nonContacts: true }))).toBe("user");
    expect(folderIcon(makeFolder({ contacts: true, channels: true }))).toBe("folder");
    expect(folderIcon(makeFolder())).toBe("folder");
  });

  it("ThemeGlyph: toggles .night strictly on dark theme and stays aria-hidden", async () => {
    const view = render(ThemeGlyph, { props: { theme: "dark", size: 20 } });
    const glyph = view.container.querySelector(".theme-glyph")!;
    expect(glyph.getAttribute("aria-hidden")).toBe("true");
    expect(glyph.classList.contains("night")).toBe(true);

    await view.rerender({ theme: "light", size: 20 });
    expect(glyph.classList.contains("night")).toBe(false);
  });

  it("PillStack: respects showPillStack, displays ghost & cache pills, and skips polling in eco mode", async () => {
    activateAccount("1");
    const cacheSpy = vi.spyOn(api, "cacheSize").mockResolvedValue(2048);
    settings.showPillStack = true;
    const priv = makeSettings({ ghostRead: true });
    const view = render(PillStack, { props: { privacy: priv, slot: "1" } });
    expect(view.getByText("Призрак")).toBeTruthy();
    await waitFor(() => expect(cacheSpy).toHaveBeenCalledTimes(1));
    expect(await view.findByText(/Кэш:/i)).toBeTruthy();
    view.unmount();

    // Eco mode pauses cacheSize polling.
    cacheSpy.mockClear();
    document.documentElement.dataset.eco = "true";
    const ecoView = render(PillStack, { props: { privacy: priv, slot: "1" } });
    await tick();
    expect(cacheSpy).not.toHaveBeenCalled();
    ecoView.unmount();

    // Disabled showPillStack hides entire container.
    delete document.documentElement.dataset.eco;
    settings.showPillStack = false;
    const hiddenView = render(PillStack, { props: { privacy: priv, slot: "1" } });
    expect(hiddenView.container.querySelector(".pill-stack")).toBeNull();
    expect(cacheSpy).not.toHaveBeenCalled();
    settings.showPillStack = true;
  });

  it("PillStack: serializes scans across visibility and account changes and stops on unmount", async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const show = (state: DocumentVisibilityState) => {
      visibility.mockReturnValue(state);
      document.dispatchEvent(new Event("visibilitychange"));
    };
    const pending: ((bytes: number) => void)[] = [];
    const scan = vi.spyOn(api, "cacheSize").mockImplementation(() => new Promise<number>(resolve => pending.push(resolve)));
    const enabled = settings.showPillStack;
    try {
      activateAccount("1");
      settings.showPillStack = true;
      const first = render(PillStack, { props: { slot: "1" } });
      for (let i = 0; i < 5; i++) { show("hidden"); show("visible"); }
      await vi.advanceTimersByTimeAsync(60_000);
      expect(scan).toHaveBeenCalledTimes(1);
      activateAccount("2");
      await first.unmount();
      const view = render(PillStack, { props: { slot: "2" } });
      expect(scan).toHaveBeenCalledTimes(1);
      pending[0](1024);
      await vi.advanceTimersByTimeAsync(0);
      expect(view.queryByText(/Кэш:/i)).toBeNull();
      expect(scan).toHaveBeenCalledTimes(2);
      pending[1](2048);
      await vi.advanceTimersByTimeAsync(0);
      expect(view.getByText("Кэш: 2 КБ")).toBeTruthy();
      show("hidden");
      await vi.advanceTimersByTimeAsync(90_000);
      expect(scan).toHaveBeenCalledTimes(2);
      show("visible");
      expect(scan).toHaveBeenCalledTimes(3);
      activateAccount("3");
      await view.rerender({ slot: "3" });
      expect(view.queryByText(/Кэш:/i)).toBeNull();
      await view.unmount();
      pending[2](4096);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(scan).toHaveBeenCalledTimes(3);
    } finally {
      settings.showPillStack = enabled;
      visibility.mockRestore();
      vi.useRealTimers();
    }
  });

  it("welcomeMotion & theme: keep in-memory fallback when localStorage.setItem throws QuotaExceededError", () => {
    const spy = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    try {
      markWelcomeSeen();
      expect(localStorage.getItem("project_alpha.welcome.seen.v1")).toBeNull();
      expect(hasSeenWelcome()).toBe(true);

      applyTheme("light", { persist: true });
      expect(localStorage.getItem("project_alpha.theme.choice.v2")).toBeNull();
      expect(savedTheme()).toBe("light");
    } finally {
      spy.mockRestore();
    }
  });
});
