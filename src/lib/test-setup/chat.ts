// Mounting helpers for Chat.svelte DOM regression tests.
import { flushSync, mount, tick, unmount as svelteUnmount } from "svelte";
import { vi, type Mock } from "vitest";
import Chat from "../../views/Chat.svelte";
import { messageJump } from "../messageJump";
import {
  activateAccount,
  type AppSettings,
  type ChatUiEvent,
  type Dialog,
  type DraftUpdate,
  type Message,
  type TypingAction,
} from "../ipc";
import { closeMenu, contextMenu, type MenuItem } from "../menu.svelte";
import type { ForumTopic } from "../forum";
import type { Overrides } from "../commandsCatalog";
import { flushLazyComponents } from "../lazy.svelte";
import { clearFailedOutgoing } from "../failedOutgoing.svelte";
import { onTestCleanup } from "./cleanup";
import { makeDialog } from "./fixtures";
import { deferredInvoke } from "./tauri";

/** The exports Svelte 5 `mount` returns for Chat.svelte. */
export type ChatExports = {
  receive: (event: ChatUiEvent) => void;
  receiveBatch: (events: ChatUiEvent[]) => void;
  isViewingLatest: (peerId?: number, topicId?: number | null) => boolean;
};

export type ChatHandlers = {
  onread: Mock<(peerId: number) => void>;
  onsent: Mock<(message: Message) => void>;
  oninfo: Mock<() => void>;
  onforward: Mock<(ids: number[]) => void>;
  onopenchat: Mock<(target: { username?: string; id?: number }) => void>;
  onopenprofile: Mock<(peerId: number) => void>;
  ondraft: Mock<(text: string, update?: DraftUpdate) => void>;
  onjumped: Mock<() => void>;
};

export type MountedChat = {
  component: ChatExports;
  target: HTMLElement;
  dialog: Dialog;
  slot: string;
  handlers: ChatHandlers;
  unmount: () => void;
};

export type MountChatOptions = {
  slot?: string;
  /** Activate the slot before mounting (default true). */
  activate?: boolean;
  dialog?: Partial<Dialog>;
  /** Oldest-first rows served by cached_history from a pre-resolved call. */
  cached?: Message[];
  initialDraft?: string;
  appSettings?: AppSettings | null;
  jumpTo?: number | null;
  typing?: { userId: number; action: TypingAction } | null;
  now?: number;
  forumTopic?: ForumTopic;
  commandOverrides?: Overrides;
};

/** Lets pending microtasks, lazy modal chunks, Svelte reactions and effects run. */
export async function settle(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    if (i > 0) await flushLazyComponents();
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

export function mountChat(options: MountChatOptions = {}): MountedChat {
  const slot = options.slot ?? "111";
  const dialog = makeDialog(options.dialog);
  if (options.activate !== false) activateAccount(slot);
  if (options.cached) {
    // The backend returns history newest first; Chat reverses it.
    deferredInvoke<Message[]>("cached_history").resolve([...options.cached].reverse());
  }
  const handlers: ChatHandlers = {
    onread: vi.fn<(peerId: number) => void>(),
    onsent: vi.fn<(message: Message) => void>(),
    oninfo: vi.fn<() => void>(),
    onforward: vi.fn<(ids: number[]) => void>(),
    onopenchat: vi.fn<(target: { username?: string; id?: number }) => void>(),
    onopenprofile: vi.fn<(peerId: number) => void>(),
    ondraft: vi.fn<(text: string, update?: DraftUpdate) => void>(),
    onjumped: vi.fn<() => void>(),
  };
  const target = document.createElement("div");
  document.body.append(target);
  const component = mount(Chat, {
    target,
    props: {
      dialog,
      slot,
      now: options.now ?? 1_700_000_000,
      initialDraft: options.initialDraft ?? "",
      appSettings: options.appSettings ?? null,
      jumpTo: messageJump(slot, dialog.id, options.jumpTo, options.forumTopic?.id),
      typing: options.typing ?? null,
      forumTopic: options.forumTopic,
      commandOverrides: options.commandOverrides ?? {},
      ...handlers,
    },
  }) as unknown as ChatExports;
  flushSync();
  let disposed = false;
  const unmount = () => {
    if (disposed) return;
    disposed = true;
    svelteUnmount(component as never);
    flushSync();
  };
  onTestCleanup(() => {
    unmount();
    clearFailedOutgoing();
  });
  return { component, target, dialog, slot, handlers, unmount };
}

/** The bubble of a message by its data key; throws when it is not drawn. */
export function messageElement(id: number): HTMLElement {
  const element = document.querySelector<HTMLElement>(`.message[data-key="${id}"]`);
  if (!element) throw new Error(`message ${id} is not rendered`);
  return element;
}

export function maybeMessageElement(id: number): HTMLElement | null {
  return document.querySelector<HTMLElement>(`.message[data-key="${id}"]`);
}

/** Fires `contextmenu` on an element and returns the items Chat opened. */
export function openContextMenu(element: HTMLElement): MenuItem[] {
  element.dispatchEvent(
    new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 10,
      clientY: 10,
    }),
  );
  flushSync();
  return [...contextMenu.items];
}

/** Runs a labelled item of the currently open context menu and closes it. */
export function runMenuAction(label: string): MenuItem {
  const item = contextMenu.items.find((candidate) => candidate.label === label);
  if (!item) {
    throw new Error(
      `no menu item "${label}" (have: ${contextMenu.items.map((entry) => entry.label).join(", ")})`,
    );
  }
  item.action();
  closeMenu();
  flushSync();
  return item;
}

/** Convenience: open the message menu and run one item. */
export function messageMenuAction(id: number, label: string): MenuItem {
  openContextMenu(messageElement(id));
  return runMenuAction(label);
}

export function click(selector: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(selector);
  if (!element) throw new Error(`no element for ${selector}`);
  element.click();
  flushSync();
  return element;
}

export function query(selector: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(selector);
}

export function typeInto(selector: string, value: string): HTMLElement {
  const field = query(selector) as HTMLTextAreaElement | HTMLInputElement | null;
  if (!field) throw new Error(`no field for ${selector}`);
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  return field;
}

/** Types into the chat composer. */
export function typeDraft(text: string): HTMLTextAreaElement {
  return typeInto("footer textarea", text) as HTMLTextAreaElement;
}

export function pressEnter(selector = "footer textarea"): void {
  const field = query(selector);
  if (!field) throw new Error(`no field for ${selector}`);
  field.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      bubbles: true,
      cancelable: true,
    }),
  );
  flushSync();
}

/** Clicks the composer send button (rendered once the draft is not empty). */
export function clickSend(): void {
  click("footer button.send");
}

/** Bumps the account epoch while a captured promise is still pending. */
export async function switchDuring<T>(pending: Promise<T>, slot: string): Promise<T> {
  activateAccount(slot);
  flushSync();
  return pending;
}

export function failedJobs(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(".failed-job")];
}

export function failedJob(): HTMLElement {
  const job = failedJobs()[0];
  if (!job) throw new Error("no failed outgoing job is rendered");
  return job;
}
