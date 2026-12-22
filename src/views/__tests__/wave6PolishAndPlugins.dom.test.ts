import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { flushSync } from "svelte";
import { isAdMessage } from "../../lib/adBlock";
import { evaluateAutoArchive, runAutoArchiveSweep } from "../../lib/autoArchiver";
import type { Message } from "../../lib/ipc";
import { reencodeImageFile } from "../../lib/jpegQuality";
import {
  applyNeuralPreset,
  CUSTOM_NEURAL_PRESET_ID,
  NEURAL_PRESETS,
} from "../../lib/neuralTyping";
import { detectRoundClientFromFilename, formatRoundReport } from "../../lib/roundDetector";
import { saveSettings, settings } from "../../lib/settings.svelte";
import { click, mountChat, openContextMenu, settle } from "../../lib/test-setup/chat";
import { makeDialog, makeMessage } from "../../lib/test-setup/fixtures";
import { stubCommand } from "../../lib/test-setup/tauri";

beforeEach(() => {
  settings.antiSpamCollapse = true;
  settings.showReadTimeUnderMessage = true;
  settings.showForwardCount = true;
  settings.roundClientBadge = true;
  settings.adBlockEnabled = true;
  settings.adBlockWhitelist = [];
  settings.adBlockKeywords = "";
  settings.undoSendEnabled = false;
  saveSettings();
});

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("Wave 6 Chat polish, virtualization, and plugin helpers", () => {
  it("renders reactions on stickers, keeps reacted round videos circular, and aggregates album reactions", async () => {
    const sticker = makeMessage(1, {
      kind: "sticker",
      text: "",
      imageW: 512,
      imageH: 512,
      fileName: "sticker.webp",
      fileSize: 1024,
      reactions: [{ emoji: "🔥", count: 3, mine: true }],
    });
    const round = makeMessage(2, {
      kind: "round",
      text: "",
      imageW: 360,
      imageH: 360,
      duration: 5,
      fileName: "video.mp4",
      reactions: [{ emoji: "❤️", count: 2, mine: false }],
    });
    const albumA = makeMessage(3, {
      kind: "photo",
      text: "",
      groupedId: "99",
      imageW: 800,
      imageH: 600,
      reactions: [{ emoji: "👍", count: 2, mine: false }],
    });
    const albumB = makeMessage(4, {
      kind: "photo",
      text: "",
      groupedId: "99",
      imageW: 800,
      imageH: 600,
      reactions: [{ emoji: "👍", count: 3, mine: true }],
    });

    mountChat({ slot: "111", cached: [sticker, round, albumA, albumB] });
    await settle();

    // Sticker reactions inside .sticker-foot
    const stickerFoot = document.querySelector(".sticker .sticker-foot");
    expect(stickerFoot).not.toBeNull();
    expect(stickerFoot?.querySelector(".sticker-reactions .reaction")?.textContent).toContain("🔥");
    expect(stickerFoot?.querySelector(".sticker-reactions .reaction")?.textContent).toContain("3");

    // Round video with reactions stays circular (.round-bubble)
    const roundEl = document.querySelector<HTMLElement>('.message[data-key="2"]');
    expect(roundEl?.classList.contains("round-bubble")).toBe(true);
    expect(roundEl?.querySelector(".foot .reaction")?.textContent).toContain("❤️");
    const roundTag = roundEl?.querySelector(".round-client-tag");
    expect(roundTag?.querySelector("svg")).not.toBeNull();
    expect(roundTag?.getAttribute("aria-label")).toContain("предположение");

    // Album reactions aggregated across parts (2 + 3 = 5)
    const albumEl = document.querySelector<HTMLElement>('.message[data-key="3"]');
    expect(albumEl?.querySelector(".foot .reaction")?.textContent).toContain("👍");
    expect(albumEl?.querySelector(".foot .reaction")?.textContent).toContain("5");
  });

  it("updates the round badge with a tablet after inspecting explicit device metadata", async () => {
    settings.roundClientDetails = true;
    stubCommand("inspect_round_video", {
      platform: "iPad",
      confidence: "high",
      majorBrand: "mp42",
      encoder: null,
      fileName: "video.mp4",
      fileSize: 4000,
      note: "Модель из метаданных видео: iPad14,3",
    });
    const view = mountChat({
      cached: [makeMessage(11, { kind: "round", fileName: "video.mp4", imageW: 360, imageH: 360 })],
    });
    await settle();
    const round = view.target.querySelector<HTMLElement>('.message[data-key="11"]')!;
    const menu = openContextMenu(round);
    const action = menu.find((item) => item.label === "Откуда записан кружок")!;
    expect(action.icon).toBe("video");
    expect(menu.find((item) => item.label === "Информация о сообщении")?.icon).toBe("info");
    expect(menu.find((item) => item.label === "Расшифровать (Groq)")?.icon).toBe("transcript");
    await action.action();
    await settle();
    expect(round.querySelector(".round-client-tag")?.getAttribute("aria-label")).toContain("iPad");
    expect(round.querySelector(".round-client-tag")?.getAttribute("data-device")).toBe("iPad");
  });

  it("opens Confirm modal before expanding a collapsed ×26 sticker run", async () => {
    const base = 1_700_000_000;
    const stickers: Message[] = Array.from({ length: 26 }, (_, idx) =>
      makeMessage(200 + idx, {
        kind: "sticker",
        text: "",
        date: base + idx,
        outgoing: false,
        senderId: 7,
        senderName: "Максим",
        imageW: 512,
        imageH: 512,
        fileName: "same_sticker.webp",
        fileSize: 2048,
      }),
    );

    mountChat({ slot: "111", cached: stickers });
    await settle();

    const badge = document.querySelector<HTMLButtonElement>(".sticker-foot .spam-badge");
    expect(badge?.textContent?.trim()).toBe("×26");
    expect(document.querySelectorAll(".row")).toHaveLength(1);

    // Clicking ×26 on a sticker opens compact anchored popover instead of expanding directly.
    click(".sticker-foot .spam-badge");
    await settle();
    const confirmBox = document.querySelector('.spam-confirm-pop[role="dialog"]');
    expect(confirmBox).not.toBeNull();
    expect(confirmBox?.textContent).toContain("Раскрыть 26 стикеров?");
    expect(document.querySelectorAll(".row")).toHaveLength(1);

    // Confirming expands the run while the chat keeps only the virtual window mounted.
    const confirmBtn = document.querySelector<HTMLButtonElement>(".spam-confirm-pop .spam-pop-confirm");
    expect(confirmBtn).not.toBeNull();
    confirmBtn?.click();
    flushSync();
    await settle();
    expect(document.querySelectorAll(".spam-badge")).toHaveLength(0);
    expect(document.querySelectorAll(".spam-collapse")).toHaveLength(1);
  });

  it("renders .read-sub timestamp beneath sent time from chat_receipts", async () => {
    const sentAt = 1_700_000_000;
    const readAt = sentAt + 120;
    stubCommand("chat_receipts", () => [{ maxId: 50, at: readAt }]);

    mountChat({
      slot: "111",
      dialog: { kind: "user", readOutbox: 50 },
      cached: [makeMessage(50, { outgoing: true, date: sentAt, text: "Прочитано?" })],
    });
    await settle();

    const readSub = document.querySelector('.message[data-key="50"] .meta .read-sub');
    expect(readSub).not.toBeNull();
    expect(readSub?.querySelector(".read-eye")).not.toBeNull();
    expect(readSub?.textContent?.trim()).toMatch(/\d{1,2}:\d{2}/);
  });

  it("puts a different-day read time below its muted date", async () => {
    const sentAt = new Date(2024, 0, 2, 10, 0).getTime() / 1000;
    const readAt = sentAt + 24 * 60 * 60 + 120;
    const readDate = new Intl.DateTimeFormat("ru", { day: "2-digit", month: "2-digit" }).format(readAt * 1000);
    stubCommand("chat_receipts", () => [{ maxId: 50, at: readAt }]);

    mountChat({
      slot: "111",
      dialog: { kind: "user", readOutbox: 50 },
      cached: [makeMessage(50, { outgoing: true, date: sentAt, text: "Длинная доставка" })],
    });
    await settle();

    const readSub = document.querySelector('.message[data-key="50"] .meta .read-sub');
    expect(readSub?.classList.contains("dated")).toBe(true);
    expect(readSub?.querySelector(".read-sub-date")?.textContent).toBe(readDate);
    expect(readSub?.querySelector(".read-sub-time")?.textContent).toMatch(/^\d{1,2}:\d{2}/);
    expect(readSub?.getAttribute("aria-label")).toContain("Прочитано");
  });

  it("scrolls virtualized list to real bottom when clicking .to-bottom orb", async () => {
    const many: Message[] = Array.from({ length: 80 }, (_, idx) =>
      makeMessage(1000 + idx, {
        text: `Сообщение #${idx + 1}`,
        date: 1_700_000_000 + idx * 10,
      }),
    );

    mountChat({ slot: "111", cached: many });
    await settle();
    await new Promise((r) => setTimeout(r, 30));

    const scroller = document.querySelector<HTMLElement>(".messages");
    expect(scroller).not.toBeNull();
    if (!scroller) return;

    Object.defineProperty(scroller, "clientHeight", { value: 600, configurable: true });
    Object.defineProperty(scroller, "scrollHeight", { value: 4800, configurable: true });

    // Simulate user scrolled far up.
    scroller.scrollTop = 400;
    scroller.dispatchEvent(new Event("scroll"));
    await new Promise((r) => setTimeout(r, 30));
    flushSync();
    await settle();

    const orb = document.querySelector<HTMLButtonElement>(".to-bottom");
    expect(orb).not.toBeNull();
    orb?.click();
    await new Promise((r) => setTimeout(r, 30));
    await settle();

    expect(scroller.scrollTop).toBe(4800);
    expect(document.querySelector(".to-bottom")).toBeNull();
  });

  it("tests adBlock, roundDetector, autoArchiver, jpegQuality, and neuralTyping helpers", async () => {
    // 1. adBlock.ts
    const channel = makeDialog({ id: 500, kind: "channel" });
    const dm = makeDialog({ id: 501, kind: "user" });
    const adMsg = makeMessage(1, { text: "Скидка 50%! #реклама erid: abcd1234" });
    const promoMsg = makeMessage(2, { text: "Промокод ALPHA — переходи https://example.com" });
    const cleanMsg = makeMessage(3, { text: "Обычный пост в канале" });

    expect(isAdMessage(adMsg, channel, { adBlockEnabled: true, adBlockKeywords: "", adBlockWhitelist: [] }).isAd).toBe(true);
    expect(isAdMessage(promoMsg, channel, { adBlockEnabled: true, adBlockKeywords: "", adBlockWhitelist: [] }).isAd).toBe(true);
    expect(isAdMessage(cleanMsg, channel, { adBlockEnabled: true, adBlockKeywords: "", adBlockWhitelist: [] }).isAd).toBe(false);
    expect(isAdMessage(adMsg, channel, { adBlockEnabled: true, adBlockKeywords: "", adBlockWhitelist: [500] }).isAd).toBe(false);
    expect(isAdMessage(adMsg, dm, { adBlockEnabled: true, adBlockKeywords: "", adBlockWhitelist: [] }).isAd).toBe(false);

    // 2. roundDetector.ts
    expect(detectRoundClientFromFilename("video.mp4")?.badge).toBe("iOS");
    expect(detectRoundClientFromFilename("round_2026.mp4")?.badge).toBe("Desktop");
    expect(detectRoundClientFromFilename("")?.badge).toBe("Android");
    expect(detectRoundClientFromFilename("custom_cam.mp4")?.badge).toBe("custom");
    const reportText = formatRoundReport({
      platform: "iOS",
      confidence: "high",
      majorBrand: "mp42",
      encoder: "Apple Core Media",
      fileName: "video.mp4",
      fileSize: 2048,
      note: "Оригинал",
    });
    expect(reportText).toContain("Платформа: iOS");
    expect(reportText).toContain("Контейнер (ftyp): mp42");

    // 3. autoArchiver.ts
    const now = 1_700_000_000;
    const dialogs = [
      makeDialog({ id: 777000, kind: "user", muted: true, lastDate: 100 }),
      makeDialog({ id: 10, kind: "saved", muted: true, lastDate: 100 }),
      makeDialog({ id: 11, kind: "user", muted: true, pinned: true, lastDate: 100 }),
      makeDialog({ id: 12, kind: "user", muted: true, unread: 0, lastDate: now - 10 }),
      makeDialog({ id: 13, kind: "user", muted: false, bot: true, unread: 0, lastDate: now - 10 }),
    ];
    const archiveCfg = {
      autoArchiveEnabled: true,
      autoArchiveMuted: true,
      autoArchiveNonContacts: false,
      autoArchiveBots: true,
      autoArchiveInactive: false,
      autoArchiveInactiveHours: 24,
      autoArchiveSkipPinned: true,
      autoArchiveSkipUnread: true,
      autoArchiveOnlyPrivate: false,
    };
    const targets = evaluateAutoArchive(dialogs, archiveCfg, now);
    expect(targets.map((d) => d.id)).toEqual([12, 13]);

    const sweep = await runAutoArchiveSweep(
      dialogs,
      archiveCfg,
      async (id) => {
        if (id === 13) throw new Error("FLOOD_WAIT_12");
      },
      { staggerMs: 0, nowSec: now },
    );
    expect(sweep).toEqual({ archivedIds: [12], floodWaitSec: 12 });

    // 4. jpegQuality.ts (graceful fallback when createImageBitmap is unavailable in jsdom)
    const fakeFile = new File([new Uint8Array([1, 2, 3, 4])], "pic.png", { type: "image/png" });
    const reencoded = await reencodeImageFile(fakeFile, { quality: 80, flipHorizontal: true });
    expect(reencoded.file).toBe(fakeFile);
    expect(reencoded.originalBytes).toBe(4);

    // 5. neuralTyping.ts presets
    expect(NEURAL_PRESETS.length).toBeGreaterThanOrEqual(10);
    const updated = applyNeuralPreset(1, settings.neuralTyping);
    expect(updated.preset).toBe(1);
    expect(updated.cps).toBe(34);
    const custom = applyNeuralPreset(CUSTOM_NEURAL_PRESET_ID, updated);
    expect(custom.preset).toBe(CUSTOM_NEURAL_PRESET_ID);
  });
});
