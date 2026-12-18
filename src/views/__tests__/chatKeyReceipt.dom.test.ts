import { expect, it, vi } from "vitest";
vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());
vi.mock("../../lib/p2pCrypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/p2pCrypto")>();
  return {
    ...actual,
    createKeyOffer: vi.fn(actual.createKeyOffer),
    markOwnKeyOfferSent: vi.fn(actual.markOwnKeyOfferSent),
    markKeyOfferReplySent: vi.fn(actual.markKeyOfferReplySent),
  };
});

import {
  _resetP2pVaultStateForTest,
  acceptKeyOffer,
  clearP2pKeysForSlot,
  clearQueuedKeyOffer,
  createKeyOffer,
  hasPendingKeyReply,
  hasQueuedKeyOffer,
  hasQueuedKeyReply,
  markKeyOfferReplySent,
  markOwnKeyOfferSent,
  parseP2pEnvelope,
  reconcileDeliveredP2pMessages,
  syncQueuedKeyOfferWithOutbox,
} from "../../lib/p2pCrypto";
import { mountChat, settle } from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";

it.each(["rejected", "queued", "switched", "sent"])("records P2P delivery only after confirmation (%s)", async (mode) => {
  clearP2pKeysForSlot("111");
  _resetP2pVaultStateForTest();
  vi.mocked(createKeyOffer).mockImplementationOnce(async () => "project_alpha-p2p:key:v1:synthetic-offer");
  vi.mocked(markOwnKeyOfferSent).mockClear();
  const result = deferredInvoke("submit_outgoing");
  const view = mountChat({ dialog: { id: 55, kind: "user" } });
  await settle();
  view.target.querySelector<HTMLButtonElement>('[aria-label="P2P чернила и капсула времени"]')!.click();
  await settle();
  view.target.querySelector<HTMLButtonElement>(".p2p-pop-btn")!.click();
  await vi.waitFor(() => expect(callsOf("submit_outgoing")).toHaveLength(1));
  if (mode === "switched") view.unmount();
  if (mode === "rejected") result.reject(new Error("offline"));
  else result.resolve(mode === "queued" ? { queued: true, messages: [] } : {
    queued: false, messages: [makeMessage(11, { peerId: 55, outgoing: true, text: "project_alpha-p2p:key:v1:synthetic-offer" })],
  });
  await settle(16);
  expect(markOwnKeyOfferSent).toHaveBeenCalledTimes(mode === "sent" ? 1 : 0);
});

it("does not restore an unrelated, rotated or already delivered offer", async () => {
  clearP2pKeysForSlot("111");
  clearP2pKeysForSlot("222");
  _resetP2pVaultStateForTest();
  const old = await createKeyOffer("111", 55, false, false);
  const own = await createKeyOffer("111", 55, true, false);
  const other = await createKeyOffer("222", 55, false, false);
  syncQueuedKeyOfferWithOutbox("111", 55, [{ label: old }, { label: other }]);
  expect(hasQueuedKeyOffer("111", 55)).toBe(false);
  syncQueuedKeyOfferWithOutbox("222", 55, [{ label: own }]);
  expect(hasQueuedKeyOffer("222", 55)).toBe(false);
  reconcileDeliveredP2pMessages("111", [{ peerId: 55, outgoing: true, text: own }]);
  syncQueuedKeyOfferWithOutbox("111", 55, [{ label: own }]);
  expect(hasQueuedKeyOffer("111", 55)).toBe(false);
});

it("waits for the initial outbox snapshot before a manual key submission", async () => {
  clearP2pKeysForSlot("111");
  _resetP2pVaultStateForTest();
  const offer = await createKeyOffer("111", 55, false, false);
  const rows = deferredInvoke("outgoing_queue");
  const view = mountChat({ dialog: { id: 55, kind: "user" } });
  await settle();
  view.target.querySelector<HTMLButtonElement>('[aria-label="P2P чернила и капсула времени"]')!.click();
  await settle();
  view.target.querySelector<HTMLButtonElement>(".p2p-pop-btn")!.click();
  await settle(16);
  rows.resolve([{ id: 8, label: offer, sending: false, error: null }]);
  await settle(16);
  expect(callsOf("submit_outgoing")).toHaveLength(0);
  expect(hasQueuedKeyOffer("111", 55)).toBe(true);
});

it("restores pending key offers from the durable queue when a chat opens", async () => {
  clearP2pKeysForSlot("111");
  _resetP2pVaultStateForTest();
  const offer = await createKeyOffer("111", 55, false, false);
  clearQueuedKeyOffer("111", 55);
  expect(hasQueuedKeyOffer("111", 55)).toBe(false);
  stubCommand("outgoing_queue", () => [{ id: 8, label: offer, sending: false, error: null }]);
  const view = mountChat({ dialog: { id: 55, kind: "user" } });
  await settle(16);
  expect(hasQueuedKeyOffer("111", 55)).toBe(true);
  view.target.querySelector<HTMLButtonElement>('[aria-label="P2P чернила и капсула времени"]')!.click();
  await settle();
  view.target.querySelector<HTMLButtonElement>(".p2p-pop-btn")!.click();
  await settle(16);
  expect(callsOf("submit_outgoing")).toHaveLength(0);

  stubCommand("outgoing_queue", () => []);
  view.component.receive({ type: "outgoingQueue", peerId: 55, topicId: null, messages: [] });
  await settle(16);
  expect(hasQueuedKeyOffer("111", 55)).toBe(false);
});

it("marks queued own P2P key offer delivered on outgoingQueue event and prevents duplicate queue submissions", async () => {
  clearP2pKeysForSlot("111");
  clearP2pKeysForSlot("222");
  clearP2pKeysForSlot("peer-slot");
  _resetP2pVaultStateForTest();
  stubCommand("submit_outgoing", () => ({ queued: true, messages: [] }));
  const peerOffer = await createKeyOffer("peer-slot", 55, false, true);
  const peerPub = (parseP2pEnvelope(peerOffer) as { kind: "key"; pubKey: string }).pubKey;
  const view = mountChat({ dialog: { id: 55, kind: "user" } });
  await settle();

  // First click queues own offer without marking delivered.
  view.target.querySelector<HTMLButtonElement>('[aria-label="P2P чернила и капсула времени"]')!.click();
  await settle();
  view.target.querySelector<HTMLButtonElement>(".p2p-pop-btn")!.click();
  await vi.waitFor(() => expect(callsOf("submit_outgoing")).toHaveLength(1));
  await settle(16);
  expect(hasQueuedKeyOffer("111", 55)).toBe(true);

  const submittedBody = (callsOf("submit_outgoing")[0].args[0] as { submission: { body: string } }).submission.body;
  // Second click while still queued must not enqueue a duplicate.
  view.target.querySelector<HTMLButtonElement>('[aria-label="P2P чернила и капсула времени"]')!.click();
  await settle();
  view.target.querySelector<HTMLButtonElement>(".p2p-pop-btn")!.click();
  await settle(16);
  expect(callsOf("submit_outgoing")).toHaveLength(1);

  // Delivery in slot 111 marks slot 111 delivered and leaves slot 222 untouched.
  view.component.receive({
    type: "outgoingQueue",
    peerId: 55,
    topicId: null,
    messages: [makeMessage(21, { peerId: 55, outgoing: true, text: submittedBody })],
  });
  await settle(16);
  expect(hasQueuedKeyOffer("111", 55)).toBe(false);
  // Once own offer is delivered, accepting peer key requires no reply offer.
  const accepted = await acceptKeyOffer("111", 55, peerPub);
  expect(accepted.replyOffer).toBeNull();
  expect(reconcileDeliveredP2pMessages("222", [makeMessage(21, { peerId: 55, outgoing: true, text: submittedBody })])).toBe(false);
});

it("tracks queued P2P reply offer until outgoingQueue delivery and ignores stale peer key receipts", async () => {
  clearP2pKeysForSlot("111");
  clearP2pKeysForSlot("peer-slot");
  _resetP2pVaultStateForTest();

  const peerOffer = await createKeyOffer("peer-slot", 55, false, true);
  const peerPub = (parseP2pEnvelope(peerOffer) as { kind: "key"; pubKey: string }).pubKey;
  const rotatedPeerOffer = await createKeyOffer("peer-slot", 55, true, true);
  const rotatedPeerPub = (parseP2pEnvelope(rotatedPeerOffer) as { kind: "key"; pubKey: string }).pubKey;
  expect(rotatedPeerPub).not.toBe(peerPub);

  stubCommand("submit_outgoing", () => ({ queued: true, messages: [] }));
  const view = mountChat({
    dialog: { id: 55, kind: "user" },
    cached: [makeMessage(10, { peerId: 55, outgoing: false, text: peerOffer })],
  });
  await settle(16);

  const acceptBtn = view.target.querySelector<HTMLButtonElement>(".p2p-btn.primary")!;
  acceptBtn.click();
  await vi.waitFor(() => expect(callsOf("submit_outgoing")).toHaveLength(1));
  await settle(16);
  expect(hasQueuedKeyReply("111", 55, peerPub)).toBe(true);
  expect(hasPendingKeyReply("111", 55, peerPub)).toBe(false);
  expect(view.target.textContent).toContain("ответный ключ в очереди");
  expect(view.target.querySelector(".p2p-btn.primary")).toBeNull();

  const replyBody = (callsOf("submit_outgoing")[0].args[0] as { submission: { body: string } }).submission.body;
  view.component.receive({
    type: "outgoingQueue",
    peerId: 55,
    topicId: null,
    messages: [makeMessage(11, { peerId: 55, outgoing: true, text: replyBody })],
  });
  await settle(16);
  expect(hasQueuedKeyReply("111", 55, peerPub)).toBe(false);
  expect(hasPendingKeyReply("111", 55, peerPub)).toBe(false);
  expect(view.target.textContent).toContain("Общий P2P-ключ установлен");

  // Stale peer key must not be marked replied to.
  expect(markKeyOfferReplySent("111", 55, rotatedPeerPub)).toBe(false);
});
