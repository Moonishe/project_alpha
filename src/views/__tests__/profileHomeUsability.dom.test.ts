import { flushSync, tick } from "svelte";
import { render } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { activateAccount, type PeerInfo } from "../../lib/ipc";
import { settings } from "../../lib/settings.svelte";
import { onTestCleanup } from "../../lib/test-setup/cleanup";
import { makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";
import { importProfileGiftModal } from "../../lib/profileGiftModal";
import InfoPanel from "../InfoPanel.svelte";

vi.mock("@tauri-apps/api/core", async () =>
  (await import("../../lib/test-setup/tauri")).tauriCoreMock());

vi.mock("../../lib/profileGiftModal", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/profileGiftModal")>();
  return { importProfileGiftModal: vi.fn(actual.importProfileGiftModal) };
});

beforeEach(() => {
  activateAccount("111");
  settings.scamRegistryEnabled = false;
  settings.linkGuardMode = "warn";
  settings.linkGuardAllowlist = [];
  stubCommand("contact_last_seen", null);
  vi.mocked(importProfileGiftModal).mockClear();
});

async function mountProfile(extra: Partial<PeerInfo> = {}) {
  const info: PeerInfo = {
    id: 7, title: "Тестовый контакт", kind: "user", username: "test_user",
    phone: null, photoId: null, about: "", birthday: null, members: null, online: null,
    commonChats: null, inviteLink: null, muted: false, telegramWarnings: null,
    media: [{ kind: "file", count: 1 }], ...extra,
  };
  stubCommand("peer_info", info);
  const target = document.createElement("div");
  document.body.append(target);
  const result = render(InfoPanel, {
    target, props: { peerId: 7, slot: "111", onclose: vi.fn(), onopenchat: vi.fn() },
  });
  onTestCleanup(result.unmount);
  await result.findByRole("button", { name: "Подарить" });
  return result;
}

it("keeps safe links clickable within typographic quotes without swallowing punctuation or making mail / unsafe URLs clickable", async () => {
  const about = 'Привет:«@demo_user». Сайт “https://example.com/a_(b)”. ‹t.me/team_a› «javascript:alert(1)» mail@company.ru';
  const view = await mountProfile({ about });
  const bio = view.container.querySelector(".about")!;
  expect(bio.textContent?.trim()).toBe(about);
  expect([...bio.querySelectorAll("button")].map(b => b.textContent)).toEqual([
    "@demo_user", "https://example.com/a_(b)", "t.me/team_a",
  ]);
  bio.querySelector("button")!.click();
  await vi.waitFor(() => expect(callsOf("open_checked_external_url").map(call => call.args[0]))
    .toEqual([{ url: "https://t.me/demo_user" }]));
});

it("shows a denied opener in the profile; copying uses its checked URL without a second launch", async () => {
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const native = deferredInvoke<void>("open_checked_external_url");
  const view = await mountProfile({ about: "https://example.com/abc" });
  view.getByRole("button", { name: "https://example.com/abc" }).click();
  await vi.waitFor(() => expect(callsOf("open_checked_external_url")).toHaveLength(1));
  native.reject(new Error("denied"));
  const button = await view.findByRole("button", { name: "Копировать адрес" });
  expect(button.closest('[role="alert"]')?.textContent).toContain("Не удалось открыть ссылку");
  button.click();
  await vi.waitFor(() => expect(copy).toHaveBeenLastCalledWith("https://example.com/abc"));
  expect(callsOf("open_checked_external_url")).toHaveLength(1);
  view.getByRole("tab", { name: /Файлы/ }).click();
  await tick();
  expect(view.queryByText("Не удалось открыть ссылку.")).toBeNull();
});

it("discards a delayed denial after changing profile section and returning", async () => {
  const native = deferredInvoke<void>("open_checked_external_url");
  const view = await mountProfile({ about: "https://example.com/abc" });
  view.getByRole("button", { name: "https://example.com/abc" }).click();
  await vi.waitFor(() => expect(callsOf("open_checked_external_url")).toHaveLength(1));
  view.getByRole("tab", { name: /Файлы/ }).click();
  await tick();
  view.getByRole("button", { name: "Вернуться в профиль" }).click();
  await tick();
  native.reject(new Error("denied"));
  await tick();
  flushSync();
  expect(view.queryByRole("button", { name: "Копировать адрес" })).toBeNull();
});

it("does not offer copying a protected shared link if its native opener fails", async () => {
  stubCommand("shared_media", [makeMessage(11, { peerId: 7, text: "https://example.com/abc", exportProtected: true })]);
  const native = deferredInvoke<void>("open_checked_external_url");
  const view = await mountProfile({ media: [{ kind: "link", count: 1 }] });
  view.getByRole("tab", { name: /Ссылки/ }).click();
  const link = await view.findByRole("button", { name: /https:\/\/example\.com\/abc/ });
  link.click();
  await vi.waitFor(() => expect(callsOf("open_checked_external_url")).toHaveLength(1));
  native.reject(new Error("denied"));
  await view.findByText("Не удалось открыть ссылку.");
  expect(view.queryByRole("button", { name: "Копировать адрес" })).toBeNull();
});

it("offers one focused, retryable gift launcher with no payment/quote on load or retry", async () => {
  let reject!: (err: Error) => void;
  vi.mocked(importProfileGiftModal).mockImplementationOnce(() => new Promise((_, no) => { reject = no; }));
  const view = await mountProfile();
  const gift = view.getByRole("button", { name: "Подарить" });
  gift.focus();
  const user = userEvent.setup();
  await user.keyboard("{Enter}{Enter}");
  expect(gift.textContent).toContain("Загрузка");
  expect(gift.getAttribute("aria-busy")).toBe("true");
  expect(importProfileGiftModal).toHaveBeenCalledTimes(1);
  reject(new Error("chunk unavailable"));
  await view.findByText("Не удалось загрузить окно подарка.");
  expect(document.activeElement).toBe(gift);
  expect(gift.textContent).toContain("Повторить");
  await user.keyboard("{Enter}");
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"][aria-label="Подписанный подарок"]')).not.toBeNull());
  expect(importProfileGiftModal).toHaveBeenCalledTimes(2);
  expect(callsOf("quote_signed_gift")).toHaveLength(0);
  expect(callsOf("confirm_signed_gift")).toHaveLength(0);
});

it("keeps the personal channel in the identity header above contact basics, IDs keyboard-accessible, and the owner visible in Files and Activity", async () => {
  const view = await mountProfile({
    about: "Информация о человеке",
    showcase: { music: null, giftCount: 0, accent: null, darkAccent: null, channel: { id: -10, title: "Мой канал", photoId: null } },
  });
  const before = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  const actions = view.getByRole("button", { name: "Написать" });
  const about = view.getByText("Информация о человеке");
  expect(before(actions, about)).toBe(true);
  const channel = view.getByRole("button", { name: "Личный канал: Мой канал" });
  expect(channel.closest(".hero")).not.toBeNull();
  expect(before(channel, actions)).toBe(true);
  const tech = view.getByRole("button", { name: "Технические данные" });
  tech.focus();
  const user = userEvent.setup();
  await user.keyboard(" ");
  expect(tech.getAttribute("aria-expanded")).toBe("true");
  expect(view.getByRole("button", { name: "Скопировать ID 7" })).toBeTruthy();
  view.getByRole("tab", { name: /Файлы/ }).click();
  await tick();
  expect(view.container.querySelector("header")?.textContent).toMatch(/Тестовый контакт\s*\/\s*Файлы/);
  view.getByRole("button", { name: "Активность" }).click();
  await tick();
  expect(view.container.querySelector("header")?.textContent).toMatch(/Тестовый контакт\s*\/\s*Активность/);
});

it("keeps a word-internal curly apostrophe in the URL while excluding the surrounding quotes", async () => {
  const view = await mountProfile({ about: "Статья: ‘https://example.com/wiki/O’Brien’." });
  const button = view.getByRole("button", { name: "https://example.com/wiki/O’Brien" });
  button.click();
  await vi.waitFor(() => expect(callsOf("open_checked_external_url")[0]?.args[0])
    .toEqual({ url: new URL("https://example.com/wiki/O’Brien").href }));
});

it("does not revive the first recipient's checkout after opening a gift sender during the lazy import", async () => {
  const real = await vi.importActual<typeof import("../../lib/profileGiftModal")>("../../lib/profileGiftModal");
  const modal = await real.importProfileGiftModal();
  let resolve!: (value: typeof modal) => void;
  vi.mocked(importProfileGiftModal).mockImplementationOnce(() => new Promise(yes => { resolve = yes; }));
  const gift = {
    key: "rose", title: "Роза", number: null, artwork: null, animation: null, pattern: null,
    patternAnimation: null, patternColor: null, textColor: null, modelRarity: null, symbolRarity: null,
    backdropRarity: null, issued: null, supply: null, date: 0, pinned: false, model: null, symbol: null,
    backdrop: null, center: null, edge: null, sender: "Дарья", senderId: 9, anonymous: false, stars: null, slug: null,
  };
  stubCommand("profile_gifts", { gifts: [gift], nextOffset: null, total: 1 });
  const view = await mountProfile({ showcase: { giftCount: 1, music: null, accent: null, darkAccent: null, channel: null } });
  view.getByRole("button", { name: "Подарить" }).click();
  await vi.waitFor(() => expect(view.container.querySelector(".gift-tile")).not.toBeNull());
  view.container.querySelector<HTMLButtonElement>(".gift-tile")!.click();
  const sender = await view.findByRole("button", { name: /Дарья/ });
  stubCommand("peer_info", {
    id: 9, title: "Дарья", kind: "user", username: "darya", media: [], phone: null, about: "", online: null,
  });
  sender.click();
  await view.findByRole("heading", { name: "Дарья" });
  resolve(modal);
  await tick();
  flushSync();
  const checkout = () => document.querySelector('[role="dialog"][aria-label="Подписанный подарок"]');
  expect(checkout()).toBeNull();
  view.getByRole("button", { name: "Назад к подарку" }).click();
  await view.findByRole("button", { name: "Подарить" });
  expect(checkout()).toBeNull();
  expect(callsOf("quote_signed_gift")).toHaveLength(0);
  expect(callsOf("confirm_signed_gift")).toHaveLength(0);
});

it("honors a fresh gift click after returning to Home without starting another pending import", async () => {
  const real = await vi.importActual<typeof import("../../lib/profileGiftModal")>("../../lib/profileGiftModal");
  const modal = await real.importProfileGiftModal();
  let resolve!: (value: typeof modal) => void;
  vi.mocked(importProfileGiftModal).mockImplementationOnce(() => new Promise(yes => { resolve = yes; }));
  const view = await mountProfile();
  view.getByRole("button", { name: "Подарить" }).click();
  view.getByRole("tab", { name: /Файлы/ }).click();
  await tick();
  view.getByRole("button", { name: "Вернуться в профиль" }).click();
  const button = await view.findByRole("button", { name: "Подарить" });
  button.click();
  await tick();
  expect(importProfileGiftModal).toHaveBeenCalledTimes(1);
  resolve(modal);
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"][aria-label="Подписанный подарок"]')).not.toBeNull());
  expect(callsOf("quote_signed_gift")).toHaveLength(0);
  expect(callsOf("confirm_signed_gift")).toHaveLength(0);
});
