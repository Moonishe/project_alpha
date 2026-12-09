import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import QuickSwitcherModal from "../QuickSwitcherModal.svelte";
import ForwardPicker from "../ForwardPicker.svelte";
import ScheduleSendModal from "../ScheduleSendModal.svelte";
import StoriesViewerModal from "../StoriesViewerModal.svelte";
import ChatComposerBanner from "../ChatComposerBanner.svelte";
import PasswordEyeIcon from "../PasswordEyeIcon.svelte";
import { makeDialog } from "../test-setup/fixtures";
import { resetTauriMock, stubCommand } from "../test-setup/tauri";
import type { PeerStoryGroup } from "../ipc";

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

beforeEach(() => {
  localStorage.clear();
  resetTauriMock();
});

afterEach(() => {
  vi.useRealTimers();
  document.querySelectorAll(".lock-overlay, .security-curtain").forEach((el) => el.remove());
  cleanup();
});

describe("UI Polish Round 2 regressions", () => {
  it("blocks Escape/Enter keyboard shortcuts in QuickSwitcherModal, ForwardPicker, and ScheduleSendModal while lock overlay is active", async () => {
    const lock = document.createElement("div");
    lock.className = "lock-overlay";
    document.body.appendChild(lock);

    const qsClose = vi.fn();
    const qsOpen = vi.fn();
    render(QuickSwitcherModal, {
      props: {
        dialogs: [makeDialog({ id: 101, title: "Алиса" })],
        folders: [],
        accounts: [],
        activeSlot: "acc1",
        theme: "dark",
        onclose: qsClose,
        onopenchat: qsOpen,
        onselectfolder: vi.fn(),
        onswitchaccount: vi.fn(),
        onopensaved: vi.fn(),
        onopensettings: vi.fn(),
        onopencontacts: vi.fn(),
        onopencleaner: vi.fn(),
        ontoggletheme: vi.fn(),
      },
    });
    await settle();

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle();
    expect(qsClose).not.toHaveBeenCalled();
    expect(qsOpen).not.toHaveBeenCalled();
    cleanup();

    const fpClose = vi.fn();
    render(ForwardPicker, {
      props: {
        dialogs: [makeDialog({ id: 101, title: "Алиса" })],
        onpick: vi.fn(),
        onclose: fpClose,
      },
    });
    await settle();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await settle();
    expect(fpClose).not.toHaveBeenCalled();
    cleanup();

    const schedClose = vi.fn();
    render(ScheduleSendModal, {
      props: {
        initialValue: "2030-01-01T10:00",
        onschedule: vi.fn(),
        oninvalid: vi.fn(),
        onclose: schedClose,
      },
    });
    await settle();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await settle();
    expect(schedClose).not.toHaveBeenCalled();
  });

  it("syncs QuickSwitcherModal active option on Tab focus without stealing Enter from focused option buttons", async () => {
    const onopenchat = vi.fn();
    render(QuickSwitcherModal, {
      props: {
        dialogs: [
          makeDialog({ id: 101, title: "Первый чат" }),
          makeDialog({ id: 102, title: "Второй чат" }),
        ],
        folders: [],
        accounts: [],
        activeSlot: "acc1",
        theme: "dark",
        onclose: vi.fn(),
        onopenchat,
        onselectfolder: vi.fn(),
        onswitchaccount: vi.fn(),
        onopensaved: vi.fn(),
        onopensettings: vi.fn(),
        onopencontacts: vi.fn(),
        onopencleaner: vi.fn(),
        ontoggletheme: vi.fn(),
      },
    });
    await settle();

    const options = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')];
    expect(options.length).toBeGreaterThanOrEqual(2);

    await fireEvent.focus(options[1]);
    await settle();
    expect(options[1].getAttribute("aria-selected")).toBe("true");

    // ArrowUp while focused on a .qs-item moves focus along with activeIndex to keep Enter synced.
    options[1].focus();
    const arrowUp = new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true });
    options[1].dispatchEvent(arrowUp);
    await settle();
    expect(options[0].getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(options[0]);

    // Keydown Enter on the focused button must NOT trigger the input-scoped custom Enter handler.
    const ev = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    options[0].dispatchEvent(ev);
    await settle();
    expect(ev.defaultPrevented).toBe(false);
    expect(onopenchat).not.toHaveBeenCalled();
  });

  it("holds StoriesViewerModal photo auto-advance until img onload fires", async () => {
    vi.useFakeTimers();
    stubCommand("story_media", "/tmp/story-1.jpg");

    const groups: PeerStoryGroup[] = [
      {
        peerId: 500,
        title: "Алиса",
        username: null,
        maxReadId: 0,
        unreadCount: 2,
        items: [
          {
            id: 1,
            peerId: 500,
            date: 1_700_000_000,
            expireDate: 1_700_086_400,
            kind: "photo",
            caption: "First",
            duration: 0,
            pinned: false,
            closeFriends: false,
            noforwards: false,
            out: false,
            viewsCount: null,
          },
          {
            id: 2,
            peerId: 500,
            date: 1_700_000_100,
            expireDate: 1_700_086_500,
            kind: "photo",
            caption: "Second",
            duration: 0,
            pinned: false,
            closeFriends: false,
            noforwards: false,
            out: false,
            viewsCount: null,
          },
        ],
      },
    ];

    const onclose = vi.fn();
    render(StoriesViewerModal, {
      props: {
        groups,
        initialPeerId: 500,
        slot: "acc1",
        ghostStories: true,
        onclose,
      },
    });
    await settle();

    const img = document.querySelector<HTMLImageElement>("img.stories-media");
    expect(img).not.toBeNull();

    // Before onload fires, advancing 6s must NOT skip the photo story.
    vi.advanceTimersByTime(6000);
    await settle();
    expect(document.body.textContent).toContain("First");
    expect(document.body.textContent).not.toContain("Second");

    // Once onload fires, the 5.5s timer starts and advances cleanly to story 2.
    await fireEvent.load(img!);
    await settle();
    vi.advanceTimersByTime(5800);
    await settle();
    expect(document.body.textContent).toContain("Second");
  });

  it("renders ellipsis instead of 0% for indeterminate uploads in ChatComposerBanner", async () => {
    const { container } = render(ChatComposerBanner, {
      props: {
        editing: null,
        replyTo: null,
        senderOf: () => "User",
        snippetOf: () => "",
        oncancelcompose: vi.fn(),
        outgoingQueue: [],
        onqueueaction: vi.fn(),
        failedOutgoing: [],
        retrying: {},
        outgoingLabel: () => "",
        onretryoutgoing: vi.fn(),
        uploads: [{ token: "u1", name: "archive.zip", done: 0, size: 0 }],
      },
    });
    await settle();
    const pct = container.querySelector(".up-pct")?.textContent?.trim();
    expect(pct).toBe("…");
  });

  it("places PasswordEyeIcon SVG mask on an untransformed outer group separate from .pw-eye-body", async () => {
    const { container } = render(PasswordEyeIcon, {
      props: { revealed: false },
    });
    await settle();
    const maskedGroup = container.querySelector("g[mask]");
    expect(maskedGroup).not.toBeNull();
    expect(maskedGroup?.classList.contains("pw-eye-body")).toBe(false);
    expect(maskedGroup?.querySelector("g.pw-eye-body")).not.toBeNull();
  });
});
