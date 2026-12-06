import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { isTextPreviewableFile, fileExtensionLower } from "../textPreview";
import { buildTimelineMarkers, ratioToItemIndex } from "../timelineScrubber";
import { compileKeywordRadar, matchKeywordRadar } from "../keywordRadar";
import { tokenizeCodeBlock } from "../codeHighlight";
import { activateAccount, previewText, type Dialog } from "../ipc";
import { resetTrackingFilter, updateTrackingFilter } from "../urlCleaner";
import QuickSwitcherModal from "../QuickSwitcherModal.svelte";
import SignedGiftModal from "../SignedGiftModal.svelte";
import FullAudioPlayerModal from "../FullAudioPlayerModal.svelte";
import BirthdaysPill from "../BirthdaysPill.svelte";
import { settings } from "../settings.svelte";

const invokeMock = vi.fn();
const httpFetchMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
  convertFileSrc: (path: string) => path,
}));

vi.mock("@tauri-apps/plugin-http", () => ({
  fetch: (...args: unknown[]) => httpFetchMock(...args),
}));

function makeDialog(overrides: Partial<Dialog> = {}): Dialog {
  return {
    id: 101,
    kind: "user",
    title: "Secret Chat",
    photoId: null,
    lastText: "top secret launch code 9999",
    lastDate: 1_700_000_000,
    lastOutgoing: false,
    lastId: 1,
    readOutbox: 1,
    unread: 0,
    unreadReactions: 0,
    pinned: false,
    localPinOrder: 0,
    archived: false,
    muted: false,
    bot: false,
    contact: true,
    presence: null,
    ...overrides,
  };
}

describe("Wave 7B audit regression tests", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    httpFetchMock.mockReset();
    resetTrackingFilter();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("#071: text preview accepts dotfiles (.env, .env.local, .gitignore) and rejects binaries", () => {
    expect(fileExtensionLower(".env")).toBe("env");
    expect(fileExtensionLower(".env.local")).toBe("env");
    expect(fileExtensionLower(".gitignore")).toBe("gitignore");
    expect(isTextPreviewableFile(".env", 256)).toBe(true);
    expect(isTextPreviewableFile(".env.production", 512)).toBe(true);
    expect(isTextPreviewableFile(".gitignore", 128)).toBe(true);
    expect(isTextPreviewableFile(".editorconfig", 128)).toBe(true);
    expect(isTextPreviewableFile("photo.png", 1024)).toBe(false);
    expect(isTextPreviewableFile("archive.bin", 1024)).toBe(false);
  });

  it("#079: timeline scrubber maps ratios using cumulative pixel heights when provided", () => {
    const items = [
      { first: { id: 1, date: 100 } },
      { first: { id: 2, date: 200 } },
      { first: { id: 3, date: 300 } },
    ];
    // Item 0 is huge (800px), items 1 & 2 are small (100px each), total = 1000px.
    const cum = new Float64Array([0, 800, 900, 1000]);
    const markers = buildTimelineMarkers(items, 2, new Set(), 32, cum, 1000);
    expect(markers).toHaveLength(1);
    expect(markers[0].ratio).toBeCloseTo(0.8, 3);
    expect(ratioToItemIndex(0.5, items.length, cum, 1000)).toBe(0);
    expect(ratioToItemIndex(0.85, items.length, cum, 1000)).toBe(1);
    expect(ratioToItemIndex(0.95, items.length, cum, 1000)).toBe(2);
  });

  it("#083: keyword radar preserves auto-self rules even with >100 custom rules", () => {
    const customRules = Array.from({ length: 120 }, (_, i) => `customword${i}`).join("\n");
    const radar = compileKeywordRadar(customRules, "Alice", "alice_dev");
    const hit = matchKeywordRadar("Привет @alice_dev, проверь задачу", radar);
    expect(hit).toBe("alice_dev");
    expect(radar.rules.some((r) => r.isAutoSelf && r.raw === "alice_dev")).toBe(true);
  });

  it("#084: code highlighter treats # as comment only in hash-comment languages", () => {
    const cssTokens = tokenizeCodeBlock("color: #ff00aa; /* ok */", "css");
    expect(cssTokens.some((t) => t.kind === "cmt" && t.text.includes("#ff00aa"))).toBe(false);
    expect(cssTokens.some((t) => t.kind === "cmt" && t.text.includes("/* ok */"))).toBe(true);

    const jsTokens = tokenizeCodeBlock("class A { #priv = 1; }", "js");
    expect(jsTokens.some((t) => t.kind === "cmt")).toBe(false);

    const pyTokens = tokenizeCodeBlock("x = 1 # python comment", "py");
    expect(pyTokens.some((t) => t.kind === "cmt" && t.text.includes("# python comment"))).toBe(true);
  });

  it("#088: previewText preserves literal bracketed user messages instead of stripping brackets", () => {
    expect(previewText("[hello]")).toBe("[hello]");
    expect(previewText("[constructor]")).toBe("[constructor]");
    expect(previewText("[photo]")).toBe("Фото");
    expect(previewText("[text]")).toBe("Сообщение");
  });

  it("#089: QuickSwitcherModal hides spoiler chat previews and excludes lastText from search", async () => {
    const { container, getByPlaceholderText } = render(QuickSwitcherModal, {
      props: {
        dialogs: [makeDialog({ id: 55, title: "Hidden Friend", lastText: "secretpassword123" })],
        folders: [],
        accounts: [],
        activeSlot: "default",
        theme: "dark",
        spoilerChatIds: [55],
        onclose: vi.fn(),
        onopenchat: vi.fn(),
        onselectfolder: vi.fn(),
        onswitchaccount: vi.fn(),
        onopensaved: vi.fn(),
        onopensettings: vi.fn(),
        onopencontacts: vi.fn(),
        onopencleaner: vi.fn(),
        ontoggletheme: vi.fn(),
      },
    });

    expect(container.textContent).not.toContain("secretpassword123");
    expect(container.textContent).toContain("Скрытое сообщение");

    const input = getByPlaceholderText(/Чаты, папки/i);
    await fireEvent.input(input, { target: { value: "secretpassword123" } });
    expect(container.textContent).not.toContain("Hidden Friend");
  });

  it("#086: SignedGiftModal locks retry on GIFT_PAYMENT_VERIFICATION_NEEDED", async () => {
    activateAccount("default");
    invokeMock
      .mockResolvedValueOnce({
        token: "tok-1",
        slug: "plush-pepe",
        stars: "100",
        expiresInSeconds: 120,
      })
      .mockRejectedValueOnce({
        code: "GIFT_PAYMENT_VERIFICATION_NEEDED",
        message: "Проверьте историю транзакций перед повтором",
      });

    const { getByPlaceholderText, getByRole } = render(SignedGiftModal, {
      props: {
        slot: "default",
        recipientId: 10,
        recipientName: "Bob",
        onclose: vi.fn(),
      },
    });

    const input = getByPlaceholderText("https://t.me/nft/…");
    await fireEvent.input(input, { target: { value: "https://t.me/nft/plush-pepe-1" } });
    await fireEvent.click(getByRole("button", { name: "Узнать цену" }));

    const confirmBtn = await waitFor(() =>
      getByRole("button", { name: /Подтвердить оплату/i }),
    );
    await fireEvent.click(confirmBtn);

    await waitFor(() => {
      const submitBtn = getByRole("button", { name: "Узнать цену" }) as HTMLButtonElement;
      expect(submitBtn.disabled).toBe(true);
    });
  });

  it("#097 & #098: urlCleaner aborts oversize streaming responses and detects same-day updates", async () => {
    const bigChunk = new Uint8Array(2 * 1024 * 1024 + 256).fill(97);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(bigChunk);
        controller.close();
      },
    });
    httpFetchMock.mockResolvedValueOnce(new Response(stream, { status: 200 }));
    await expect(updateTrackingFilter()).rejects.toThrow(/filter too large/i);

    const filterV1 = "! TimeUpdated: 2026-12-06T01:00:00+00:00\n||example.com^$removeparam=utm_source\n";
    const filterV2 = "! TimeUpdated: 2026-12-06T09:30:00+00:00\n||example.com^$removeparam=utm_source\n||example.com^$removeparam=fbclid\n";

    httpFetchMock
      .mockResolvedValueOnce(new Response(filterV1, { status: 200 }))
      .mockResolvedValueOnce(new Response(filterV2, { status: 200 }));

    const r1 = await updateTrackingFilter();
    expect(r1.updated).toBe(true);
    expect(r1.date).toBe("2026-12-06");

    const r2 = await updateTrackingFilter();
    expect(r2.updated).toBe(true);
    expect(r2.date).toBe("2026-12-06");
  });

  it("#099: FullAudioPlayerModal times out stalled lyrics requests and recovers to error state", async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
    );

    const { getByRole, container } = render(FullAudioPlayerModal, {
      props: {
        title: "Artist - Song",
        artist: "Artist",
        playing: false,
        position: 0,
        duration: 180,
        playbackRate: 1,
        onclose: vi.fn(),
        ontoggle: vi.fn(),
        onseek: vi.fn(),
        onrate: vi.fn(),
      },
    });

    const lyricsBtn = getByRole("button", { name: /Текст/i });
    await fireEvent.click(lyricsBtn);
    await vi.advanceTimersByTimeAsync(10_500);

    await waitFor(() => {
      expect(container.textContent).toContain("Превышено время ожидания");
    });
  });

  it("#085: BirthdaysPill updates relative labels when date rolls over past midnight", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 6, 23, 59, 50));
    const prevShow = settings.showBirthdaysPill;
    settings.showBirthdaysPill = true;
    invokeMock.mockResolvedValueOnce([
      { peerId: 7, name: "Masha", day: 7, month: 12, year: 1995 },
    ]);

    try {
      const { container } = render(BirthdaysPill, {
        props: { slot: "default", onopenchat: vi.fn() },
      });

      await waitFor(() => {
        expect(container.textContent).toContain("Завтра");
      });

      await vi.advanceTimersByTimeAsync(15_000);
      await waitFor(() => {
        expect(container.textContent).toContain("Сегодня");
      });
    } finally {
      settings.showBirthdaysPill = prevShow;
    }
  });
});
