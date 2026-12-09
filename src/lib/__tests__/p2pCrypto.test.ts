import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acceptKeyOffer,
  clearP2pKeysForSlot,
  createKeyOffer,
  decryptInvisibleInk,
  decryptTimeCapsule,
  encryptInvisibleInk,
  encryptTimeCapsule,
  getPeerKeyFingerprint,
  hasPeerKey,
  isPeerKeyVerified,
  parseP2pEnvelope,
  verifyPeerKey,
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
    // Out-of-band safety fingerprint matches on both peers and is required before encrypting.
    const aliceFp = await getPeerKeyFingerprint("alice", 200);
    const bobFp = await getPeerKeyFingerprint("bob", 100);
    expect(aliceFp).toBeTruthy();
    expect(aliceFp).toBe(bobFp);
    await expect(encryptInvisibleInk("alice", 200, "секретный текст")).rejects.toThrow(/отпечаток/i);
    await verifyPeerKey("alice", 200, aliceFp!);
    await verifyPeerKey("bob", 100, bobFp!);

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
    await verifyPeerKey("alice", 200);
    await verifyPeerKey("bob", 100);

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
    await verifyPeerKey("alice", 200);
    await verifyPeerKey("bob", 100);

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
    // Rotating/replacing keys invalidates prior verification until re-verified out-of-band.
    expect(isPeerKeyVerified("alice", 200)).toBe(false);
    await verifyPeerKey("alice", 200);
    await verifyPeerKey("bob", 100);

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

  it("tombstones wiped slots when localStorage.setItem fails so stale keys cannot resurrect", async () => {
    const backing = new Map<string, string>();
    let failWrites = false;
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (failWrites) throw new Error("quota exceeded");
        backing.set(k, v);
      },
      removeItem: (k: string) => {
        backing.delete(k);
      },
      clear: () => backing.clear(),
      key: () => null,
      length: 0,
    });
    try {
      const a = parseP2pEnvelope(await createKeyOffer("alice", 400));
      const b = parseP2pEnvelope(await createKeyOffer("bob", 401));
      if (!a || a.kind !== "key" || !b || b.kind !== "key") return;
      await acceptKeyOffer("alice", 400, b.pubKey);
      expect(hasPeerKey("alice", 400)).toBe(true);

      failWrites = true;
      expect(clearP2pKeysForSlot("alice")).toBe(false);
      // Stale localStorage still contains alice's old key, but readStore must not resurrect it.
      expect(hasPeerKey("alice", 400)).toBe(false);
      // Retrying while storage is still failing continues to report false.
      expect(clearP2pKeysForSlot("alice")).toBe(false);

      // Once storage recovers, retrying persists the wipe cleanly.
      failWrites = false;
      expect(clearP2pKeysForSlot("alice")).toBe(true);
      expect(hasPeerKey("alice", 400)).toBe(false);
    } finally {
      failWrites = false;
      clearP2pKeysForSlot("alice");
      clearP2pKeysForSlot("bob");
      vi.unstubAllGlobals();
    }
  });

  it("reports false and tombstones slot when localStorage.getItem throws during wipe", async () => {
    const backing = new Map<string, string>();
    let failReads = false;
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => {
        if (failReads) throw new Error("storage read denied");
        return backing.get(k) ?? null;
      },
      setItem: (k: string, v: string) => {
        backing.set(k, v);
      },
      removeItem: (k: string) => {
        backing.delete(k);
      },
      clear: () => backing.clear(),
      key: () => null,
      length: 0,
    });
    try {
      const a = parseP2pEnvelope(await createKeyOffer("alice", 410));
      const b = parseP2pEnvelope(await createKeyOffer("bob", 411));
      if (!a || a.kind !== "key" || !b || b.kind !== "key") return;
      await acceptKeyOffer("alice", 410, b.pubKey);
      await acceptKeyOffer("bob", 411, a.pubKey);

      failReads = true;
      expect(clearP2pKeysForSlot("alice")).toBe(false);

      // Once reads recover, alice stays tombstoned while bob's keys remain intact.
      failReads = false;
      expect(hasPeerKey("alice", 410)).toBe(false);
      expect(hasPeerKey("bob", 411)).toBe(true);
      expect(clearP2pKeysForSlot("alice")).toBe(true);
      expect(hasPeerKey("bob", 411)).toBe(true);
    } finally {
      failReads = false;
      clearP2pKeysForSlot("alice");
      clearP2pKeysForSlot("bob");
      vi.unstubAllGlobals();
    }
  });

  it("blocks encryption on unverified MITM key substitution and rejects mismatched fingerprints", async () => {
    const aOffer = parseP2pEnvelope(await createKeyOffer("alice", 500));
    const bOffer = parseP2pEnvelope(await createKeyOffer("bob", 501));
    const malloryOffer = parseP2pEnvelope(await createKeyOffer("mallory", 502));
    if (
      !aOffer || aOffer.kind !== "key" ||
      !bOffer || bOffer.kind !== "key" ||
      !malloryOffer || malloryOffer.kind !== "key"
    ) {
      return;
    }
    try {
      await acceptKeyOffer("alice", 500, bOffer.pubKey);
      const legitimateFp = await getPeerKeyFingerprint("alice", 500);
      await expect(verifyPeerKey("alice", 500, "0000-0000-0000-0000")).rejects.toThrow(/не совпадает/i);
      await verifyPeerKey("alice", 500, legitimateFp!);
      expect(isPeerKeyVerified("alice", 500)).toBe(true);

      // MITM swaps peer key offer -> verification MUST reset and encryption MUST fail closed.
      await acceptKeyOffer("alice", 500, malloryOffer.pubKey);
      expect(isPeerKeyVerified("alice", 500)).toBe(false);
      await expect(encryptInvisibleInk("alice", 500, "secret")).rejects.toThrow(/отпечаток/i);

      // Clearing a slot in Tauri mode MUST scrub plaintext localStorage copies so keys cannot resurrect.
      const win = globalThis as unknown as Record<string, unknown>;
      const prevTauri = win.__TAURI_INTERNALS__;
      win.__TAURI_INTERNALS__ = {};
      try {
        expect(clearP2pKeysForSlot("alice")).toBe(true);
        expect(hasPeerKey("alice", 500)).toBe(false);
      } finally {
        if (prevTauri === undefined) {
          delete win.__TAURI_INTERNALS__;
        } else {
          win.__TAURI_INTERNALS__ = prevTauri;
        }
      }
    } finally {
      clearP2pKeysForSlot("mallory");
    }
  });
});
