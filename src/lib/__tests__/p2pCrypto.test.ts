import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acceptKeyOffer,
  clearP2pKeysForSlot,
  createKeyOffer,
  decryptInvisibleInk,
  decryptTimeCapsule,
  encryptInvisibleInk,
  encryptTimeCapsule,
  parseP2pEnvelope,
} from "../p2pCrypto";

afterEach(() => {
  clearP2pKeysForSlot("alice");
  clearP2pKeysForSlot("bob");
});

describe("p2pCrypto ECDH + AES-GCM invisible ink & time capsule", () => {
  it("exchanges keys and round-trips invisible ink only between paired peers", async () => {
    const aliceOffer = await createKeyOffer("alice", 200);
    const aliceEnv = parseP2pEnvelope(aliceOffer);
    expect(aliceEnv?.kind).toBe("key");
    if (!aliceEnv || aliceEnv.kind !== "key") return;

    const bobRes = await acceptKeyOffer("bob", 100, aliceEnv.pubKey);
    expect(bobRes.replyOffer).toBeTruthy();
    const bobEnv = parseP2pEnvelope(bobRes.replyOffer!);
    expect(bobEnv?.kind).toBe("key");
    if (!bobEnv || bobEnv.kind !== "key") return;

    await acceptKeyOffer("alice", 200, bobEnv.pubKey);

    const sealed = await encryptInvisibleInk("alice", 200, "секретный текст");
    const parsedInk = parseP2pEnvelope(sealed);
    expect(parsedInk?.kind).toBe("ink");
    if (!parsedInk || parsedInk.kind !== "ink") return;

    const decrypted = await decryptInvisibleInk("bob", 100, parsedInk);
    expect(decrypted).toBe("секретный текст");

    // A third slot without the shared key cannot decrypt.
    await createKeyOffer("eve", 100);
    await expect(decryptInvisibleInk("eve", 100, parsedInk)).rejects.toThrow();
    clearP2pKeysForSlot("eve");
  });

  it("keeps time capsule locked until unlockAt and rejects timestamp tampering via AAD", async () => {
    const aliceOffer = await createKeyOffer("alice", 200);
    const bobOffer = await createKeyOffer("bob", 100);
    const aKey = parseP2pEnvelope(aliceOffer);
    const bKey = parseP2pEnvelope(bobOffer);
    if (!aKey || aKey.kind !== "key" || !bKey || bKey.kind !== "key") return;
    await acceptKeyOffer("alice", 200, bKey.pubKey);
    await acceptKeyOffer("bob", 100, aKey.pubKey);

    const unlockAt = 1_800_000_120;
    const raw = await encryptTimeCapsule("alice", 200, "привет из прошлого", unlockAt);
    const cap = parseP2pEnvelope(raw);
    expect(cap?.kind).toBe("capsule");
    if (!cap || cap.kind !== "capsule") return;

    const lockedRes = await decryptTimeCapsule("bob", 100, cap, (unlockAt - 60) * 1000);
    expect(lockedRes).toEqual({ locked: true, remainingSec: 60 });

    const openedRes = await decryptTimeCapsule("bob", 100, cap, unlockAt * 1000);
    expect(openedRes).toEqual({ locked: false, text: "привет из прошлого" });

    // Tampering with unlockAt fails AES-GCM AAD authentication.
    await expect(
      decryptTimeCapsule("bob", 100, { ...cap, unlockAt: unlockAt - 3600 }, unlockAt * 1000),
    ).rejects.toThrow();
  });

  it("retains previous peer and own keys so history still decrypts after key rotation", async () => {
    const a1 = parseP2pEnvelope(await createKeyOffer("alice", 200));
    const b1 = parseP2pEnvelope(await createKeyOffer("bob", 100));
    if (!a1 || a1.kind !== "key" || !b1 || b1.kind !== "key") return;
    await acceptKeyOffer("alice", 200, b1.pubKey);
    await acceptKeyOffer("bob", 100, a1.pubKey);

    const oldInk = parseP2pEnvelope(await encryptInvisibleInk("alice", 200, "история до ротации"));
    const unlockAt = 1_800_000_500;
    const oldCap = parseP2pEnvelope(
      await encryptTimeCapsule("alice", 200, "капсула до ротации", unlockAt),
    );
    if (!oldInk || oldInk.kind !== "ink" || !oldCap || oldCap.kind !== "capsule") return;

    // Both peers rotate keys and re-exchange offers.
    const a2 = parseP2pEnvelope(await createKeyOffer("alice", 200, true));
    const b2 = parseP2pEnvelope(await createKeyOffer("bob", 100, true));
    if (!a2 || a2.kind !== "key" || !b2 || b2.kind !== "key") return;
    await acceptKeyOffer("alice", 200, b2.pubKey);
    await acceptKeyOffer("bob", 100, a2.pubKey);

    // Historical messages still decrypt for both sender and recipient.
    expect(await decryptInvisibleInk("bob", 100, oldInk)).toBe("история до ротации");
    expect(await decryptInvisibleInk("alice", 200, oldInk)).toBe("история до ротации");
    expect(await decryptTimeCapsule("bob", 100, oldCap, unlockAt * 1000)).toEqual({
      locked: false,
      text: "капсула до ротации",
    });

    // Messages with the rotated keys also decrypt cleanly.
    const newInk = parseP2pEnvelope(await encryptInvisibleInk("alice", 200, "после ротации"));
    if (!newInk || newInk.kind !== "ink") return;
    expect(await decryptInvisibleInk("bob", 100, newInk)).toBe("после ротации");
  });

  it("serializes concurrent createKeyOffer calls and falls back cleanly on storage errors", async () => {
    const [o1, o2] = await Promise.all([createKeyOffer("alice", 300), createKeyOffer("alice", 300)]);
    const e1 = parseP2pEnvelope(o1);
    const e2 = parseP2pEnvelope(o2);
    expect(e1?.kind).toBe("key");
    expect(e2?.kind).toBe("key");
    if (e1?.kind === "key" && e2?.kind === "key") {
      expect(e1.pubKey).toBe(e2.pubKey);
    }

    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota exceeded");
      },
      removeItem: () => {},
      clear: () => {},
      key: () => null,
      length: 0,
    });
    try {
      const o3 = await createKeyOffer("bob", 301);
      const e3 = parseP2pEnvelope(o3);
      expect(e3?.kind).toBe("key");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
