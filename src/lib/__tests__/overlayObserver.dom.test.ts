import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ariaModalOpen,
  modalOpen,
  observeNotificationPanes,
} from "../overlay";

const disposers: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

async function flushMutations(): Promise<void> {
  await Promise.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function watch(pane: HTMLElement, update = vi.fn<(primary: boolean, split: boolean) => void>()) {
  const dispose = observeNotificationPanes(pane, undefined, update);
  if (dispose) disposers.push(dispose);
  return update;
}

describe("shared overlay mutation observer", () => {
  it("scopes app observation to the portal root and shallow ancestors", () => {
    const shell = document.createElement("div");
    const host = document.createElement("div");
    host.className = "app-overlays-root";
    const chat = document.createElement("div");
    const pane = document.createElement("div");
    chat.append(pane);
    shell.append(host, chat);
    document.body.append(shell);

    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    watch(pane);

    expect(observe).toHaveBeenCalledWith(host, expect.objectContaining({ childList: true, subtree: true }));
    expect(observe).not.toHaveBeenCalledWith(document.body, expect.objectContaining({ subtree: true }));
    expect(observe).toHaveBeenCalledWith(chat, expect.objectContaining({ attributes: true }));
    expect(observe).toHaveBeenCalledWith(chat, expect.objectContaining({ childList: true, subtree: false }));
  });

  it("updates for portal overlays and Main security siblings, but ignores unrelated body changes", async () => {
    const shell = document.createElement("div");
    const host = document.createElement("div");
    host.className = "app-overlays-root";
    const pane = document.createElement("div");
    shell.append(host, pane);
    document.body.append(shell);

    const update = watch(pane);
    update.mockClear();

    const unrelated = document.createElement("div");
    document.body.append(unrelated);
    await flushMutations();
    expect(update).not.toHaveBeenCalled();

    const modal = document.createElement("div");
    modal.className = "modal";
    host.append(modal);
    await flushMutations();
    expect(update).toHaveBeenLastCalledWith(false, false);

    modal.remove();
    await flushMutations();
    expect(update).toHaveBeenLastCalledWith(true, false);

    const security = document.createElement("div");
    security.className = "security-curtain";
    shell.append(security);
    await flushMutations();
    expect(update).toHaveBeenLastCalledWith(false, false);
    security.remove();
    await flushMutations();
    expect(update).toHaveBeenLastCalledWith(true, false);
  });

  it("does not rebuild observer targets for ordinary child changes inside the portal", async () => {
    const host = document.createElement("div");
    host.className = "app-overlays-root";
    const pane = document.createElement("div");
    document.body.append(host, pane);
    watch(pane);

    const query = vi.spyOn(document, "querySelector");
    host.append(document.createElement("div"));
    await flushMutations();

    expect(query).not.toHaveBeenCalledWith(".app-overlays-root");
  });

  it("tracks a new host sibling that becomes a covering layer later", async () => {
    const shell = document.createElement("div");
    const host = document.createElement("div");
    host.className = "app-overlays-root";
    const pane = document.createElement("div");
    shell.append(host, pane);
    document.body.append(shell);

    const update = watch(pane);
    update.mockClear();

    const curtain = document.createElement("div");
    shell.append(curtain);
    await flushMutations();
    expect(update).not.toHaveBeenCalled();

    curtain.classList.add("security-curtain");
    await flushMutations();
    expect(update).toHaveBeenLastCalledWith(false, false);

    curtain.remove();
    await flushMutations();
    expect(update).toHaveBeenLastCalledWith(true, false);

    const modal = document.createElement("div");
    shell.append(modal);
    await flushMutations();
    modal.setAttribute("aria-modal", "true");
    await flushMutations();
    expect(update).toHaveBeenLastCalledWith(false, false);
  });

  it.each(["hidden", "inert", "aria-hidden"])("tracks pane ancestor %s changes without a subtree watch", async (attribute) => {
    const host = document.createElement("div");
    host.className = "app-overlays-root";
    const paneParent = document.createElement("section");
    const pane = document.createElement("div");
    paneParent.append(pane);
    document.body.append(host, paneParent);

    const update = watch(pane);
    update.mockClear();
    paneParent.setAttribute(attribute, attribute === "aria-hidden" ? "true" : "");
    await flushMutations();
    expect(update).toHaveBeenLastCalledWith(false, false);

    paneParent.removeAttribute(attribute);
    await flushMutations();
    expect(update).toHaveBeenLastCalledWith(true, false);
  });

  it.each(["hidden", "inert", "aria-hidden"])("ignores an aria-modal layer beneath %s", (attribute) => {
    const ancestor = document.createElement("div");
    const modal = document.createElement("div");
    modal.setAttribute("aria-modal", "true");
    ancestor.append(modal);
    ancestor.setAttribute(attribute, attribute === "aria-hidden" ? "true" : "");
    document.body.append(ancestor);

    expect(modalOpen()).toBe(false);
    expect(ariaModalOpen()).toBe(false);
  });

  it("watches direct body children when no app portal host exists", async () => {
    const pane = document.createElement("div");
    document.body.append(pane);
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    const update = watch(pane);
    update.mockClear();
    expect(observe).toHaveBeenCalledWith(document.body, expect.objectContaining({ childList: true, subtree: false }));
    expect(observe).not.toHaveBeenCalledWith(document.body, expect.objectContaining({ subtree: true }));

    const modal = document.createElement("div");
    modal.className = "modal";
    document.body.append(modal);
    await flushMutations();
    expect(update).toHaveBeenLastCalledWith(false, false);

    modal.remove();
    await flushMutations();
    expect(update).toHaveBeenLastCalledWith(true, false);

    update.mockClear();
    const lateCurtain = document.createElement("div");
    document.body.append(lateCurtain);
    await flushMutations();
    expect(update).not.toHaveBeenCalled();

    lateCurtain.classList.add("security-curtain");
    await flushMutations();
    expect(update).toHaveBeenLastCalledWith(false, false);
  });
});
