import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { migrateLegacyLocalStorage, readMigratedStorage } from "../storageMigration";
import {
  acceptKeyOffer,
  clearP2pKeysForSlot,
  createKeyOffer,
  decryptInvisibleInk,
  decryptTimeCapsule,
  encryptInvisibleInk,
  encryptTimeCapsule,
  hasP2pEnvelopePrefix,
  hasPeerKey,
  parseP2pEnvelope,
  verifyPeerKey,
} from "../p2pCrypto";
import { clearSlotWebData } from "../slotWipe";

describe("project_alpha soft storage & P2P migration", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    clearP2pKeysForSlot("alice");
    clearP2pKeysForSlot("bob");
    localStorage.clear();
  });

  it("migrates legacy kyus.* and kyus:* keys without overwriting existing project_alpha.* keys", () => {
    localStorage.setItem("kyus.theme", "dark");
    localStorage.setItem("kyus.drafts", JSON.stringify({ "1:2": "hello" }));
    localStorage.setItem("kyus:mirror:slot1:10->20", '{"v":2,"ranges":[[1,5]]}');
    localStorage.setItem("kyus.folder", "99"); // retired unscoped key: left alone
    // Existing target key must win over legacy key.
    localStorage.setItem("kyus.sidebarWidth", "280");
    localStorage.setItem("project_alpha.sidebarWidth", "340");

    const count = migrateLegacyLocalStorage();
    expect(count).toBe(3);

    expect(localStorage.getItem("project_alpha.theme")).toBe("dark");
    expect(localStorage.getItem("kyus.theme")).toBeNull();
    expect(localStorage.getItem("project_alpha.drafts")).toBe(JSON.stringify({ "1:2": "hello" }));
    expect(localStorage.getItem("kyus.drafts")).toBeNull();
    expect(localStorage.getItem("project_alpha:mirror:slot1:10->20")).toBe('{"v":2,"ranges":[[1,5]]}');
    expect(localStorage.getItem("kyus:mirror:slot1:10->20")).toBeNull();
    expect(localStorage.getItem("project_alpha.sidebarWidth")).toBe("340");
    expect(localStorage.getItem("project_alpha.folder")).toBeNull();
  });

  it("readMigratedStorage keeps legacy key intact when localStorage.setItem throws", () => {
    localStorage.setItem("kyus.theme", "dark");
    const spy = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded");
    });
    try {
      expect(readMigratedStorage("project_alpha.theme", "kyus.theme")).toBe("dark");
      expect(localStorage.getItem("kyus.theme")).toBe("dark");
    } finally {
      spy.mockRestore();
    }
  });

  it("emits project_alpha-* P2P envelopes while still parsing & decrypting legacy kyus-* envelopes", async () => {
    const aOffer = await createKeyOffer("alice", 200);
    const bOffer = await createKeyOffer("bob", 100);
    expect(aOffer.startsWith("project_alpha-p2p:key:v1:")).toBe(true);
    expect(hasP2pEnvelopePrefix(aOffer)).toBe(true);

    const aEnv = parseP2pEnvelope(aOffer);
    const bEnv = parseP2pEnvelope(bOffer);
    expect(aEnv?.kind).toBe("key");
    expect(bEnv?.kind).toBe("key");
    if (!aEnv || aEnv.kind !== "key" || !bEnv || bEnv.kind !== "key") return;

    // Legacy kyus-p2p key offer parses identically.
    const legacyKeyOffer = `kyus-p2p:key:v1:${aEnv.pubKey}`;
    expect(hasP2pEnvelopePrefix(legacyKeyOffer)).toBe(true);
    expect(parseP2pEnvelope(legacyKeyOffer)).toEqual(aEnv);

    await acceptKeyOffer("alice", 200, bEnv.pubKey);
    await acceptKeyOffer("bob", 100, aEnv.pubKey);
    await verifyPeerKey("alice", 200);
    await verifyPeerKey("bob", 100);

    const ink = await encryptInvisibleInk("alice", 200, "секрет");
    expect(ink.startsWith("project_alpha-ink:v1:")).toBe(true);
    const legacyInk = ink.replace("project_alpha-ink:v1:", "kyus-ink:v1:");
    expect(hasP2pEnvelopePrefix(legacyInk)).toBe(true);
    const parsedLegacyInk = parseP2pEnvelope(legacyInk);
    expect(parsedLegacyInk?.kind).toBe("ink");
    if (parsedLegacyInk?.kind === "ink") {
      expect(await decryptInvisibleInk("bob", 100, parsedLegacyInk)).toBe("секрет");
    }

    const unlockAt = 1_800_000_200;
    const cap = await encryptTimeCapsule("alice", 200, "капсула", unlockAt);
    expect(cap.startsWith("project_alpha-capsule:v1:")).toBe(true);
    const legacyCap = cap.replace("project_alpha-capsule:v1:", "kyus-capsule:v1:");
    const parsedLegacyCap = parseP2pEnvelope(legacyCap);
    expect(parsedLegacyCap?.kind).toBe("capsule");
    if (parsedLegacyCap?.kind === "capsule") {
      expect(await decryptTimeCapsule("bob", 100, parsedLegacyCap, unlockAt * 1000)).toEqual({
        locked: false,
        text: "капсула",
      });
    }

    // Legacy kyus:p2p:v1 storage key is still readable before migration.
    const currentRaw = localStorage.getItem("project_alpha:p2p:v1");
    expect(currentRaw).toBeTruthy();
    localStorage.removeItem("project_alpha:p2p:v1");
    localStorage.setItem("kyus:p2p:v1", currentRaw!);
    expect(hasPeerKey("alice", 200)).toBe(true);
  });

  it("clearSlotWebData wipes both project_alpha.* and unmigrated legacy kyus.* keys for a slot", () => {
    localStorage.setItem("project_alpha.drafts", JSON.stringify({ "slot-a:1": "new", "slot-b:1": "keep" }));
    localStorage.setItem("kyus.drafts", JSON.stringify({ "slot-a:2": "old", "slot-b:2": "keep-old" }));
    localStorage.setItem("project_alpha:mirror:slot-a:1->2", "{}");
    localStorage.setItem("kyus:mirror:slot-a:3->4", "{}");
    localStorage.setItem("kyus:mirror:slot-b:3->4", "{}");

    expect(clearSlotWebData("slot-a")).toBe(true);
    expect(localStorage.getItem("project_alpha.drafts")).toBe(JSON.stringify({ "slot-b:1": "keep" }));
    expect(localStorage.getItem("kyus.drafts")).toBe(JSON.stringify({ "slot-b:2": "keep-old" }));
    expect(localStorage.getItem("project_alpha:mirror:slot-a:1->2")).toBeNull();
    expect(localStorage.getItem("kyus:mirror:slot-a:3->4")).toBeNull();
    expect(localStorage.getItem("kyus:mirror:slot-b:3->4")).toBe("{}");
  });
});
