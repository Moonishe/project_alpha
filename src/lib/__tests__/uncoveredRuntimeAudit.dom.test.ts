import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { render } from "@testing-library/svelte";
import { SvelteMap } from "svelte/reactivity";
import { startAudioFadeIn } from "../audioCrossfade";
import { playCustomNotifySound } from "../notifySound";
import AlphaLiquidEmblem from "../AlphaLiquidEmblem.svelte";
import CustomEmoji from "../CustomEmoji.svelte";
import NeuralTypingPreview from "../NeuralTypingPreview.svelte";
import FullAudioPlayerModal from "../FullAudioPlayerModal.svelte";
import P2pSealedMessage from "../P2pSealedMessage.svelte";
import RichText from "../RichText.svelte";
import BlockedUsersModal from "../BlockedUsersModal.svelte";
import LocalChannelsModal from "../LocalChannelsModal.svelte";
import GlassColorPicker from "../GlassColorPicker.svelte";
import CreatePollModal from "../CreatePollModal.svelte";
import StoriesViewerModal from "../StoriesViewerModal.svelte";
import { api } from "../ipc";
import * as ipcModule from "../ipc";
import * as moderation from "../moderation.svelte";
import { settings } from "../settings.svelte";
import { assessWebLink, parseDomainListSnapshot } from "../linkGuard";
import { compileLinearRegex } from "../linearRegex";
import { stripImageMetadataBytes } from "../metadataStrip";
import { getPasscodeState } from "../passcode";
import { tokenizeCodeBlock } from "../codeHighlight";
import { createPillSpring } from "../liquidGlass/spring";

describe("Uncovered runtime audit regressions", () => {
  const mounted: Array<ReturnType<typeof mount>> = [];

  beforeEach(() => {
    document.body.innerHTML = "";
  });

  afterEach(() => {
    while (mounted.length > 0) {
      const inst = mounted.pop();
      if (inst) unmount(inst);
    }
    vi.restoreAllMocks();
  });

  it("audioCrossfade handles non-finite durations and hidden document without staying silent", () => {
    const audio = document.createElement("audio");
    audio.volume = 0.2;

    startAudioFadeIn(audio, Number.NaN, 0.8);
    expect(audio.volume).toBeCloseTo(0.8);

    audio.volume = 0.1;
    startAudioFadeIn(audio, Number.POSITIVE_INFINITY, 0.65);
    expect(audio.volume).toBeCloseTo(0.65);

    const hiddenSpy = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    audio.volume = 0;
    startAudioFadeIn(audio, 800, 0.75);
    expect(audio.volume).toBeCloseTo(0.75);
    hiddenSpy.mockRestore();
  });

  it("notifySound uses monotonic clock so backward Date.now jumps do not silence notifications", () => {
    const startMock = vi.fn();
    const stopMock = vi.fn();
    const closeMock = vi.fn().mockResolvedValue(undefined);
    let created = 0;

    class FakeAudioContext {
      state = "running";
      currentTime = 0;
      destination = {};
      constructor() {
        created += 1;
      }
      resume = vi.fn().mockResolvedValue(undefined);
      close = closeMock;
      createGain() {
        return {
          connect: vi.fn(),
          gain: {
            setValueAtTime: vi.fn(),
            exponentialRampToValueAtTime: vi.fn(),
          },
        };
      }
      createOscillator() {
        return {
          type: "sine",
          connect: vi.fn(),
          frequency: {
            setValueAtTime: vi.fn(),
            exponentialRampToValueAtTime: vi.fn(),
          },
          start: startMock,
          stop: stopMock,
          onended: null as null | (() => void),
        };
      }
    }

    const prevCtx = (window as unknown as { AudioContext?: unknown }).AudioContext;
    (window as unknown as { AudioContext: unknown }).AudioContext = FakeAudioContext;
    let fakePerf = 1000;
    let fakeDate = 1_700_000_000_000;
    vi.spyOn(performance, "now").mockImplementation(() => fakePerf);
    vi.spyOn(Date, "now").mockImplementation(() => fakeDate);

    try {
      playCustomNotifySound("pop");
      expect(created).toBe(1);
      expect(startMock).toHaveBeenCalledTimes(1);

      // Simulate Windows NTP moving wall clock backwards by 1 hour while monotonic advances 400ms.
      fakeDate -= 3_600_000;
      fakePerf += 400;
      playCustomNotifySound("bell");
      expect(created).toBe(2);
      expect(startMock).toHaveBeenCalledTimes(2);
    } finally {
      (window as unknown as { AudioContext?: unknown }).AudioContext = prevCtx;
    }
  });

  it("AlphaLiquidEmblem mounts multiple instances with unique SVG defs IDs", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    mounted.push(mount(AlphaLiquidEmblem, { target: host, props: { id: "drawer-emblem", progress: 0.5, phase: "downloading" } }));
    mounted.push(mount(AlphaLiquidEmblem, { target: host, props: { id: "modal-emblem", progress: 1, phase: "ready" } }));
    flushSync();

    const ids = [...host.querySelectorAll("[id]")].map((el) => el.id);
    expect(ids.length).toBeGreaterThan(2);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("CustomEmoji falls back to sparkle glyph when img fails to load", async () => {
    const release = vi.fn();
    vi.spyOn(ipcModule, "customEmojiUrl").mockResolvedValue("blob:fake-emoji");
    vi.spyOn(ipcModule, "acquireSharedSizedImage").mockResolvedValue({
      url: "blob:fake-emoji",
      release,
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    vi.stubGlobal("IntersectionObserver", undefined);
    try {
      mounted.push(mount(CustomEmoji, { target: host, props: { id: "12345" } }));
      flushSync();
    } finally {
      vi.unstubAllGlobals();
    }
    await new Promise((r) => setTimeout(r, 0));
    flushSync();

    const img = host.querySelector("img");
    expect(img).not.toBeNull();
    img!.dispatchEvent(new Event("error"));
    flushSync();

    expect(host.querySelector("img")).toBeNull();
    expect(host.textContent).toContain("✨");
    expect(release).toHaveBeenCalledOnce();
  });

  it("CustomEmoji ignores a detached image error after changing accounts", async () => {
    vi.spyOn(ipcModule, "customEmojiUrl").mockImplementation(async (id, slot) => `asset://${slot}/${id}`);
    const first = vi.fn();
    const current = vi.fn();
    vi.spyOn(ipcModule, "acquireSharedSizedImage")
      .mockImplementationOnce(async (url) => ({ url, release: first }))
      .mockImplementationOnce(async (url) => ({ url, release: current }));
    vi.stubGlobal("IntersectionObserver", undefined);
    const view = render(CustomEmoji, { props: { id: "42", slot: "111" } });
    try {
      const old = await view.findByRole("presentation");
      expect(old.getAttribute("src")).toBe("asset://111/42");
      await view.rerender({ id: "42", slot: "222" });
      await new Promise(r => setTimeout(r, 0));
      flushSync();
      expect(old.isConnected).toBe(false);
      expect(first).toHaveBeenCalledOnce();
      old.dispatchEvent(new Event("error"));
      flushSync();
      expect(current).not.toHaveBeenCalled();
      expect(view.container.querySelector("img")?.getAttribute("src")).toBe("asset://222/42");
    } finally {
      view.unmount();
      vi.unstubAllGlobals();
    }
    expect(current).toHaveBeenCalledOnce();
  });

  it("CustomEmoji cancels off-screen decodes and releases late results after re-entry", async () => {
    const lookup = vi.spyOn(ipcModule, "customEmojiUrl").mockResolvedValue("asset://preview");
    const release = vi.fn();
    const current = vi.fn();
    let finish!: () => void;
    const acquire = vi.spyOn(ipcModule, "acquireSharedSizedImage").mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ url: "blob:sized", release });
    })).mockResolvedValueOnce({ url: "blob:current", release: vi.fn() })
      .mockResolvedValueOnce({ url: "blob:current", release: current });
    let visible!: (flag: boolean) => void;
    vi.stubGlobal("IntersectionObserver", class {
      constructor(private callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        visible = (isIntersecting) => {
          this.callback([{ target, isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
          flushSync();
        };
      }
      unobserve() {}
      disconnect() {}
    });
    try {
      mounted.push(mount(CustomEmoji, { target: document.body, props: { id: "42", slot: "111" } }));
      flushSync();
      expect(lookup).not.toHaveBeenCalled();
      visible(true);
      await Promise.resolve();
      expect(lookup).toHaveBeenCalledWith("42", "111");
      const signal = acquire.mock.calls[0][3];
      expect(signal?.aborted).toBe(false);
      visible(false);
      expect(signal?.aborted).toBe(true);
      visible(true);
      await Promise.resolve();
      expect(acquire.mock.calls[1][3]?.aborted).toBe(false);
      finish();
      await new Promise(r => setTimeout(r, 0));
      flushSync();
      expect(release).toHaveBeenCalledOnce();
      const old = document.querySelector(".ce-wrap img")!;
      expect(old.getAttribute("src")).toBe("blob:current");
      visible(false);
      expect(document.querySelector(".ce-wrap img")).toBeNull();
      visible(true);
      await new Promise(r => setTimeout(r, 0));
      flushSync();
      expect(old.isConnected).toBe(false);
      old.dispatchEvent(new Event("error"));
      flushSync();
      expect(current).not.toHaveBeenCalled();
      expect(document.querySelector(".ce-wrap img")?.getAttribute("src")).toBe("blob:current");
      visible(false);
      expect(current).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("NeuralTypingPreview mounts cleanly with default settings", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    mounted.push(mount(NeuralTypingPreview, { target: host, props: {} }));
    flushSync();

    expect(host.textContent?.length).toBeGreaterThan(0);
    settings.neuralTyping = { ...settings.neuralTyping, preset: 11 };
    flushSync();
    expect(host.querySelector("button")).not.toBeNull();
  });

  it("FullAudioPlayerModal commits range seek exactly once on change", () => {
    const onseek = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    mounted.push(
      mount(FullAudioPlayerModal, {
        target: host,
        props: {
          title: "Track",
          duration: 120,
          position: 10,
          ontoggle: vi.fn(),
          onseek,
          onrate: vi.fn(),
          onclose: vi.fn(),
        },
      }),
    );
    flushSync();

    const range = host.querySelector('input[type="range"]') as HTMLInputElement;
    expect(range).not.toBeNull();
    range.value = "42";
    range.dispatchEvent(new Event("input", { bubbles: true }));
    expect(onseek).not.toHaveBeenCalled();

    range.dispatchEvent(new Event("change", { bubbles: true }));
    expect(onseek).toHaveBeenCalledTimes(1);
    expect(onseek).toHaveBeenCalledWith(42);
  });

  it("P2pSealedMessage renders time capsule without leaking ciphertext as plaintext", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    mounted.push(
      mount(P2pSealedMessage, {
        target: host,
        props: {
          slot: "default",
          peerId: 42,
          envelope: {
            kind: "capsule",
            unlockAt: Math.floor(Date.now() / 1000) + 3600,
            iv: "AAAA",
            ct: "SECRET_CIPHERTEXT_BLOB",
          },
        },
      }),
    );
    flushSync();
    expect(host.textContent).not.toContain("SECRET_CIPHERTEXT_BLOB");
  });

  it("updates a capsule at label boundaries and rechecks elapsed time when visible", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-15T08:00:00.250Z"));
      const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
      const host = document.createElement("div");
      const unlockAt = Math.floor(Date.now() / 1000) + 3659;
      mounted.push(mount(P2pSealedMessage, {
        target: host,
        props: { slot: "default", peerId: 42, envelope: { kind: "capsule", unlockAt, iv: "AAAA", ct: "ABCD" } },
      }));
      flushSync();
      expect(host.textContent).toContain("1 ч 0 мин");
      vi.advanceTimersToNextTimer();
      flushSync();
      expect(host.textContent).toContain("59 мин 59 с");
      hidden.mockReturnValue(true);
      document.dispatchEvent(new Event("visibilitychange"));
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(3600_000);
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event("visibilitychange"));
      flushSync();
      expect(host.textContent).toContain("Открыть капсулу");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("RichText hides unrevealed spoiler content from screen readers until revealed", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    mounted.push(
      mount(RichText, {
        target: host,
        props: {
          text: "Secret code 9999",
          entities: [{ kind: "spoiler", offset: 7, length: 9 }],
          onlink: vi.fn(),
          onmention: vi.fn(),
          onmentionid: vi.fn(),
        },
      }),
    );
    flushSync();

    const spoilerBtn = host.querySelector('[role="button"]') as HTMLElement;
    expect(spoilerBtn).not.toBeNull();
    expect(spoilerBtn.getAttribute("aria-expanded")).toBe("false");
    expect(spoilerBtn.querySelector('[aria-hidden="true"]')?.textContent).toBe("code 9999");

    spoilerBtn.click();
    flushSync();
    expect(spoilerBtn.getAttribute("aria-expanded")).toBe("true");
    expect(spoilerBtn.querySelector('[aria-hidden="true"]')).toBeNull();
  });

  it("BlockedUsersModal reloads cleanly and ignores stale account responses on slot switch", async () => {
    let resolveA!: (rows: moderation.BlockedPeerDetail[]) => void;
    const loadSpy = vi
      .spyOn(moderation, "loadBlockedPeerDetails")
      .mockImplementationOnce(() => new Promise((r) => { resolveA = r; }))
      .mockResolvedValueOnce([
        { id: 202, name: "Account B Blocked", username: "user_b", isBot: false, blockedDate: 1700000000 },
      ]);

    const host = document.createElement("div");
    document.body.appendChild(host);
    const state = new SvelteMap<string, string>([["slot", "slotA"]]);
    const wrapper = mount(BlockedUsersModal, {
      target: host,
      props: {
        get slot() {
          return state.get("slot")!;
        },
        onclose: vi.fn(),
      },
    });
    mounted.push(wrapper);
    flushSync();
    expect(loadSpy).toHaveBeenCalledWith("slotA");

    const search = host.querySelector<HTMLInputElement>(".bu-search")!;
    search.value = "user_a";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();
    expect(search.value).toBe("user_a");

    state.set("slot", "slotB");
    flushSync();
    await Promise.resolve();
    await Promise.resolve();
    flushSync();

    // Late Account A response arrives AFTER Account B loaded: must NOT overwrite B!
    resolveA([{ id: 101, name: "Account A Stale", username: "user_a", isBot: false, blockedDate: 1700000000 }]);
    await Promise.resolve();
    flushSync();

    expect(search.value).toBe("");
    expect(host.textContent).toContain("Account B Blocked");
    expect(host.textContent).not.toContain("Account A Stale");
  });

  it("LocalChannelsModal triggers sequenced reload after removing a channel", async () => {
    const listSpy = vi
      .spyOn(api, "listLocalChannels")
      .mockResolvedValueOnce([
        {
          peerId: 500,
          accessHash: 1,
          title: "Hellas News",
          username: "hellasnews",
          photoId: null,
          unreadCount: 2,
          lastMsgId: 10,
          lastDate: 1700000000,
          lastText: "Hello",
          addedAt: 1700000000,
          subscriptionId: "hellas",
          readThroughId: 10,
        },
      ])
      .mockResolvedValueOnce([]);
    const removeSpy = vi.spyOn(api, "removeLocalChannel").mockResolvedValue(true);

    const host = document.createElement("div");
    document.body.appendChild(host);
    mounted.push(
      mount(LocalChannelsModal, {
        target: host,
        props: {
          open: true,
          accountSlot: "default",
          onopenchannel: vi.fn(),
          onclose: vi.fn(),
        },
      }),
    );
    flushSync();
    await new Promise((r) => setTimeout(r, 0));
    flushSync();

    expect(host.textContent).toContain("Hellas News");
    const removeBtn = host.querySelector('button.del-btn[aria-label="Удалить канал"]') as HTMLButtonElement | null;
    expect(removeBtn).not.toBeNull();
    removeBtn!.click();
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
    expect(removeSpy).toHaveBeenCalledWith(500, "hellas", "default");
    expect(listSpy).toHaveBeenCalledTimes(2);
  });

  it("GlassColorPicker closes popover when disabled flips true while open", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const state = new SvelteMap<string, boolean>([["disabled", false]]);
    mounted.push(
      mount(GlassColorPicker, {
        target: host,
        props: {
          value: "#3b82f6",
          label: "Accent",
          get disabled() {
            return state.get("disabled")!;
          },
          oninput: vi.fn(),
          oncommit: vi.fn(),
        },
      }),
    );
    flushSync();

    const trigger = host.querySelector('[data-testid="glass-color-trigger"]') as HTMLButtonElement;
    trigger.click();
    flushSync();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    state.set("disabled", true);
    flushSync();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("CreatePollModal blocks Escape while internal onsubmit promise is still pending", async () => {
    let resolveSubmit!: () => void;
    const onclose = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    mounted.push(
      mount(CreatePollModal, {
        target: host,
        props: {
          busy: false,
          onsubmit: () => new Promise<void>((r) => { resolveSubmit = r; }),
          onclose,
        },
      }),
    );
    flushSync();

    const inputs = host.querySelectorAll<HTMLInputElement>('input[type="text"]');
    expect(inputs.length).toBeGreaterThanOrEqual(3);
    inputs[0].value = "Question?";
    inputs[0].dispatchEvent(new Event("input", { bubbles: true }));
    inputs[1].value = "Yes";
    inputs[1].dispatchEvent(new Event("input", { bubbles: true }));
    inputs[2].value = "No";
    inputs[2].dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();

    const form = host.querySelector("form")!;
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    flushSync();

    // While internal submitting promise is pending, Escape must NOT close the modal.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(onclose).not.toHaveBeenCalled();

    resolveSubmit();
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
  });

  it("StoriesViewerModal isolates public-view confirmations per account slot", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const state = new SvelteMap<string, string>([["slot", "slotA"]]);
    const storyGroup = {
      peerId: 777,
      title: "Peer 777",
      username: "peer777",
      maxReadId: 0,
      unreadCount: 1,
      items: [
        {
          id: 1,
          peerId: 777,
          date: 1700000000,
          expireDate: 1700086400,
          caption: "Hi",
          kind: "photo" as const,
          duration: 5,
          pinned: false,
          closeFriends: false,
          noforwards: false,
          out: false,
          viewsCount: null,
        },
      ],
    };
    mounted.push(
      mount(StoriesViewerModal, {
        target: host,
        props: {
          groups: [storyGroup],
          initialPeerId: 777,
          get slot() {
            return state.get("slot")!;
          },
          ghostStories: false,
          warnWithoutGhost: true,
          onclose: vi.fn(),
        },
      }),
    );
    flushSync();

    // Confirm public view for peer 777 in slotA.
    const confirmBtn = host.querySelector<HTMLButtonElement>("button.st-btn-primary");
    expect(confirmBtn).toBeTruthy();
    confirmBtn!.click();
    flushSync();
    expect(host.querySelector("button.st-btn-primary")).toBeNull();

    // Switch to slotB with the SAME peer 777: confirmation prompt must re-appear!
    state.set("slot", "slotB");
    flushSync();
    const confirmBtnB = host.querySelector<HTMLButtonElement>("button.st-btn-primary");
    expect(confirmBtnB).toBeTruthy();
  });

  it("linkGuard rejects Unicode userinfo smuggling in snapshots and flags bidi spoof labels", () => {
    expect(() =>
      parseDomainListSnapshot(
        JSON.stringify({
          version: 1,
          expiresAt: Date.now() + 60_000,
          domains: ["é@example.com"],
        }),
      ),
    ).toThrow(/invalid domain/i);

    const bidi = assessWebLink({
      href: "https://example.com/pay",
      label: "https://example.com/\u202egepj",
    });
    expect(bidi.kind).toBe("confirm");
    if (bidi.kind === "confirm") {
      expect(bidi.reasons).toContain("label-host-mismatch");
    }
  });

  it("linearRegex rejects standalone and stacked counted quantifiers", () => {
    expect(compileLinearRegex("{2,3}")).toBeNull();
    expect(compileLinearRegex("a{2}{3}")).toBeNull();
    expect(compileLinearRegex("a{2,4}")).not.toBeNull();
  });

  it("metadataStrip removes APP1 EXIF from multi-scan progressive JPEGs", () => {
    // Minimal synthetic progressive JPEG: SOI + APP1(Exif) + SOS(1) + scan1 + SOS(2) + scan2 + EOI
    const progressive = new Uint8Array([
      0xff, 0xd8, // SOI
      0xff, 0xe1, 0x00, 0x0a, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x11, 0x22, // APP1 Exif
      0xff, 0xda, 0x00, 0x04, 0x01, 0x02, // SOS #1
      0xaa, 0xff, 0x00, 0xbb, // entropy scan #1 with stuffed 0xFF 0x00
      0xff, 0xda, 0x00, 0x04, 0x03, 0x04, // SOS #2
      0xcc, 0xdd, // entropy scan #2
      0xff, 0xd9, // EOI
    ]);
    const res = stripImageMetadataBytes(progressive);
    expect(res.format).toBe("jpeg");
    expect(res.stripped).toBe(true);
    expect(res.removedTags.length).toBeGreaterThan(0);
    // Output must still contain both SOS scans and EOI, and no APP1 marker (0xFF 0xE1).
    expect(res.bytes[0]).toBe(0xff);
    expect(res.bytes[1]).toBe(0xd8);
    expect(res.bytes[res.bytes.length - 2]).toBe(0xff);
    expect(res.bytes[res.bytes.length - 1]).toBe(0xd9);
    let hasApp1 = false;
    for (let i = 0; i + 1 < res.bytes.length; i++) {
      if (res.bytes[i] === 0xff && res.bytes[i + 1] === 0xe1) hasApp1 = true;
    }
    expect(hasApp1).toBe(false);
  });

  it("passcode treats malformed panic-code fields as corrupt instead of silently dropping panic protection", () => {
    localStorage.setItem(
      "project_alpha.passcode.v1",
      JSON.stringify({
        version: 1,
        saltHex: "aabbccdd",
        pinHashHex: "11223344",
        panicSaltHex: "deadbeef",
        panicHashHex: "NOT_HEX",
        autoLockMinutes: 15,
      }),
    );
    const st = getPasscodeState();
    // Corrupt fail-closed record reports enabled=true with autoLockMinutes=0 (not the tampered 15).
    expect(st.enabled).toBe(true);
    expect(st.hasPanicCode).toBe(false);
    expect(st.autoLockMinutes).toBe(0);
    localStorage.removeItem("project_alpha.passcode.v1");
  });

  it("GlassColorPicker yields Escape to .hidden-pin-backdrop security overlay", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    mounted.push(
      mount(GlassColorPicker, {
        target: host,
        props: {
          value: "#3b82f6",
          label: "Accent",
          oninput: vi.fn(),
          oncommit: vi.fn(),
        },
      }),
    );
    flushSync();

    const trigger = host.querySelector('[data-testid="glass-color-trigger"]') as HTMLButtonElement;
    trigger.click();
    flushSync();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    const pinBackdrop = document.createElement("div");
    pinBackdrop.className = "hidden-pin-backdrop";
    document.body.appendChild(pinBackdrop);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    flushSync();
    // Picker stays open while .hidden-pin-backdrop owns Escape.
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    pinBackdrop.remove();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    flushSync();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("codeHighlight tokenizes unterminated block comments in linear time without UI freeze", () => {
    const t0 = performance.now();
    const tokens = tokenizeCodeBlock("/* ".repeat(5461), "js");
    const elapsed = performance.now() - t0;
    expect(tokens.length).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(200);
  });

  it("CustomEmoji keeps fixed inline-flex wrapper dimensions before and after load", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    mounted.push(
      mount(CustomEmoji, {
        target: host,
        props: { id: "123456", size: 22 },
      }),
    );
    flushSync();
    const wrap = host.querySelector(".ce-wrap") as HTMLElement | null;
    expect(wrap).not.toBeNull();
    expect(wrap!.style.width).toBe("22px");
    expect(wrap!.style.height).toBe("22px");
  });

  it("createPillSpring clears will-change after setDragOffset(0) + clearDragOffset()", () => {
    const container = document.createElement("div");
    const pill = document.createElement("div");
    container.appendChild(pill);
    document.body.appendChild(container);
    const ctrl = createPillSpring(container, pill, "x");
    ctrl.setDragOffset(0);
    expect(pill.style.willChange).toBe("transform");
    ctrl.clearDragOffset();
    expect(pill.style.willChange).toBe("auto");
    ctrl.destroy();
  });
});
