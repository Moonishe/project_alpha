import { describe, expect, it } from "vitest";
import {
  ALL_ACCOUNT_PRIVACY_LOCK_FIELDS,
  PRIVACY_PRESET_DEFS,
  applyPresetToProfile,
  applyTripleToProfile,
  buildExplicitTriplePatch,
  buildGlobalPresetPatch,
  buildPresetPatch,
  buildTriplePatch,
  computeGhostModeState,
  computePrivacyPresetId,
  diffPrivacyPreset,
  diffResetToDefault,
  formatGhostToggleToast,
  formatMaskedAccountLabel,
  getPresetWrites,
  isAnyFieldBusy,
  isFieldBusy,
  isValidPrivacySlot,
  addBusyFields,
  presetOwnedFields,
  presetSnapshotFromSettings,
  removeBusyFields,
  resolveGhostEditorTarget,
} from "../ghostModeState";
import { makeSettings } from "../test-setup/fixtures";
import type { AccountPrivacyProfile } from "../ipc";

function makeProfile(overrides: Partial<AccountPrivacyProfile> = {}): AccountPrivacyProfile {
  return {
    ghostRead: false,
    ghostTyping: false,
    ghostOnline: false,
    markReadAfterSend: false,
    saveDeleted: false,
    saveTtl: false,
    cacheRemovedChats: false,
    spoilerChatIds: [],
    ...overrides,
  };
}

describe("isValidPrivacySlot", () => {
  it("matches Rust validate_slot rules", () => {
    expect(isValidPrivacySlot("101")).toBe(true);
    expect(isValidPrivacySlot("slot_a-1")).toBe(true);
    expect(isValidPrivacySlot("")).toBe(false);
    expect(isValidPrivacySlot(" ")).toBe(false);
    expect(isValidPrivacySlot(null)).toBe(false);
    expect(isValidPrivacySlot(undefined)).toBe(false);
    expect(isValidPrivacySlot("..")).toBe(false);
    expect(isValidPrivacySlot("a/b")).toBe(false);
    expect(isValidPrivacySlot("a\\b")).toBe(false);
    expect(isValidPrivacySlot("a.b")).toBe(false);
    expect(isValidPrivacySlot("аккаунт")).toBe(false);
  });
});

describe("computeGhostModeState — W01 matrix", () => {
  it("returns loading state and disables action when privacy is null", () => {
    const st = computeGhostModeState(null, "slot-a");
    expect(st.state).toBe("loading");
    expect(st.source).toBe("loading");
    expect(st.statusLabel).toBe("Проверяем…");
    expect(st.toggleAction).toBe("none");
    expect(st.ariaPressed).toBe(false);
    expect(st.triple).toEqual({ ghostRead: false, ghostTyping: false, ghostOnline: false });
  });

  it("fails closed on invalid non-empty slot without substituting another account", () => {
    const privacy = makeSettings({
      ghostRead: true,
      ghostTyping: true,
      ghostOnline: true,
      accountPrivacy: { "slot-a": makeProfile({ ghostRead: true }) },
    });
    const st = computeGhostModeState(privacy, "../slot-a");
    expect(st.source).toBe("invalid");
    expect(st.validSlot).toBe(false);
    expect(st.toggleAction).toBe("none");
    expect(st.statusLabel).toBe("Неизвестный аккаунт");
    expect(st.triple).toEqual({ ghostRead: false, ghostTyping: false, ghostOnline: false });
    expect(st.otherActiveOverrideSlots).toEqual(["slot-a"]);
  });

  const allCombos: Array<[boolean, boolean, boolean]> = [
    [false, false, false],
    [true, false, false],
    [false, true, false],
    [false, false, true],
    [true, true, false],
    [true, false, true],
    [false, true, true],
    [true, true, true],
  ];

  for (const [r, t, o] of allCombos) {
    const count = Number(r) + Number(t) + Number(o);
    const expectedState = count === 0 ? "off" : count === 3 ? "on" : "partial";
    const expectedAction = count > 0 ? "disable" : "enable";
    const expectedPressed = count === 0 ? false : count === 3 ? true : "mixed";

    it(`handles triple (${r},${t},${o}) inheriting global defaults`, () => {
      const privacy = makeSettings({
        ghostRead: r,
        ghostTyping: t,
        ghostOnline: o,
        accountPrivacy: {},
      });
      const st = computeGhostModeState(privacy, "slot-a");
      expect(st.source).toBe("global");
      expect(st.hasOverride).toBe(false);
      expect(st.state).toBe(expectedState);
      expect(st.activeCount).toBe(count);
      expect(st.toggleAction).toBe(expectedAction);
      expect(st.ariaPressed).toBe(expectedPressed);
      expect(st.scopeLabel).toBe("По умолчанию");
      if (expectedState === "off") expect(st.statusLabel).toBe("Выключен");
      if (expectedState === "on") expect(st.statusLabel).toBe("Включён");
      if (expectedState === "partial") {
        expect(st.statusLabel).toBe(`Частично · ${count} из 3`);
        expect(st.statusDetail.length).toBeGreaterThan(0);
      }
      expect(st.statusDetail.includes("прочтение")).toBe(r);
      expect(st.statusDetail.includes("набор")).toBe(t);
      expect(st.statusDetail.includes("онлайн")).toBe(o);
    });

    it(`handles triple (${r},${t},${o}) in account override even when global is opposite`, () => {
      const privacy = makeSettings({
        ghostRead: !r,
        ghostTyping: !t,
        ghostOnline: !o,
        accountPrivacy: {
          "slot-a": makeProfile({ ghostRead: r, ghostTyping: t, ghostOnline: o }),
        },
      });
      const st = computeGhostModeState(privacy, "slot-a");
      expect(st.source).toBe("account");
      expect(st.hasOverride).toBe(true);
      expect(st.state).toBe(expectedState);
      expect(st.activeCount).toBe(count);
      expect(st.toggleAction).toBe(expectedAction);
      expect(st.ariaPressed).toBe(expectedPressed);
      expect(st.scopeLabel).toBe("Для этого аккаунта");
      expect(st.triple).toEqual({ ghostRead: r, ghostTyping: t, ghostOnline: o });
    });
  }

  it("treats explicit false in account override as stronger than global true", () => {
    const privacy = makeSettings({
      ghostRead: true,
      ghostTyping: true,
      ghostOnline: true,
      saveDeleted: true,
      accountPrivacy: {
        "slot-a": makeProfile({ ghostRead: false, ghostTyping: false, ghostOnline: false, saveDeleted: false }),
      },
    });
    const st = computeGhostModeState(privacy, "slot-a");
    expect(st.state).toBe("off");
    expect(st.statusLabel).toBe("Выключен");
    expect(st.retention.saveDeleted).toBe(false);
    expect(st.toggleAction).toBe("enable");
  });

  it("keeps Stories, retention, markReadAfterSend, shredBeforeDelete, and TheLooker separate from triple status", () => {
    const privacy = makeSettings({
      ghostRead: false,
      ghostTyping: false,
      ghostOnline: false,
      markReadAfterSend: true,
      saveDeleted: true,
      saveTtl: true,
      cacheRemovedChats: true,
      ghostStories: true,
      ghostReadOnReply: true,
      ghostReadOnReact: true,
      ghostReadOnVoice: true,
      shredBeforeDelete: true,
    });
    const st = computeGhostModeState(privacy, "slot-a", { theLookerEnabled: true });
    expect(st.state).toBe("off");
    expect(st.activeCount).toBe(0);
    expect(st.statusLabel).toBe("Выключен");
    expect(st.toggleAction).toBe("enable");
    expect(st.retention).toEqual({
      markReadAfterSend: true,
      saveDeleted: true,
      saveTtl: true,
      cacheRemovedChats: true,
    });
    expect(st.globalFeatures).toEqual({
      ghostStories: true,
      ghostReadOnReply: true,
      ghostReadOnReact: true,
      ghostReadOnVoice: true,
      shredBeforeDelete: true,
      theLookerEnabled: true,
    });
  });

  it("isolates A override from B inheritance and reports other overrides accurately", () => {
    const privacy = makeSettings({
      ghostRead: false,
      ghostTyping: false,
      ghostOnline: false,
      accountPrivacy: {
        "slot-a": makeProfile({ ghostRead: true, ghostTyping: true, ghostOnline: false }),
        "slot-c": makeProfile({ ghostRead: false, ghostTyping: false, ghostOnline: false, saveDeleted: true }),
      },
    });
    const stA = computeGhostModeState(privacy, "slot-a");
    const stB = computeGhostModeState(privacy, "slot-b");
    expect(stA.source).toBe("account");
    expect(stA.state).toBe("partial");
    expect(stA.statusLabel).toBe("Частично · 2 из 3");
    expect(stA.otherOverrideSlots).toEqual(["slot-c"]);
    expect(stA.otherActiveOverrideSlots).toEqual([]);

    expect(stB.source).toBe("global");
    expect(stB.state).toBe("off");
    expect(stB.otherOverrideSlots).toEqual(["slot-a", "slot-c"]);
    expect(stB.otherActiveOverrideSlots).toEqual(["slot-a"]);
  });

  it("merges spoilerChatIds from accountPrivacy and spoilerChatsBySlot without mutation", () => {
    const original = [5, 2];
    const privacy = makeSettings({
      accountPrivacy: { "slot-a": makeProfile({ spoilerChatIds: original }) },
      spoilerChatsBySlot: { "slot-a": [2, 9] },
    });
    const st = computeGhostModeState(privacy, "slot-a");
    expect(st.exceptions.spoilerChatIds).toEqual([2, 5, 9]);
    expect(original).toEqual([5, 2]);
  });

  it("ignores prototype keys like toString when checking override existence", () => {
    const privacy = makeSettings({ ghostRead: true });
    const st = computeGhostModeState(privacy, "toString");
    expect(st.hasOverride).toBe(false);
    expect(st.source).toBe("global");
  });

  it("formats partial toggle toast clearly", () => {
    const st = computeGhostModeState(
      makeSettings({ ghostTyping: true, ghostOnline: true }),
      "slot-a",
    );
    expect(formatGhostToggleToast(st)).toBe("Ghost Mode: частично · 2 из 3 · скрыты набор и онлайн");
  });
});

describe("applyTripleToProfile", () => {
  it("changes ONLY the triple and preserves markReadAfterSend, retention, and spoilerChatIds", () => {
    const base = makeProfile({
      ghostRead: true,
      ghostTyping: false,
      ghostOnline: true,
      markReadAfterSend: true,
      saveDeleted: true,
      saveTtl: true,
      cacheRemovedChats: true,
      spoilerChatIds: [11, 22],
    });
    const off = applyTripleToProfile(base, false);
    expect(off).toEqual({
      ghostRead: false,
      ghostTyping: false,
      ghostOnline: false,
      markReadAfterSend: true,
      saveDeleted: true,
      saveTtl: true,
      cacheRemovedChats: true,
      spoilerChatIds: [11, 22],
    });
    expect(off.spoilerChatIds).not.toBe(base.spoilerChatIds);
  });
});

describe("Privacy presets — single source of truth & custom detection", () => {
  it("matches all defined presets identically in global scope and detects custom on any single field change", () => {
    for (const def of PRIVACY_PRESET_DEFS) {
      const snap = {
        ghostRead: def.values.ghostRead === true,
        ghostTyping: def.values.ghostTyping === true,
        ghostOnline: def.values.ghostOnline === true,
        saveDeleted: def.values.saveDeleted === true,
        saveTtl: def.values.saveTtl === true,
        cacheRemovedChats: def.values.cacheRemovedChats === true,
        shredBeforeDelete: def.values.shredBeforeDelete === true,
      };
      expect(computePrivacyPresetId(snap, "global")).toBe(def.id);
      expect(getPresetWrites(snap, def.id, "global")).toEqual([]);

      // Flipping ANY single managed field must produce "custom".
      for (const key of Object.keys(snap) as Array<keyof typeof snap>) {
        const mutated = { ...snap, [key]: !snap[key] };
        const id = computePrivacyPresetId(mutated, "global");
        expect(id).toBe("custom");
        const diff = diffPrivacyPreset(mutated, def.id, "global");
        expect(diff).toHaveLength(1);
        expect(diff[0].key).toBe(key);
        expect(diff[0].from).toBe(!snap[key]);
        expect(diff[0].to).toBe(snap[key]);
      }
    }
  });

  it("excludes global-only fields (shredBeforeDelete) from account-scope comparison and writes", () => {
    const privacy = makeSettings({
      shredBeforeDelete: true,
      ghostStories: true,
      accountPrivacy: {
        "slot-a": makeProfile({
          ghostRead: true,
          ghostTyping: true,
          ghostOnline: true,
          saveDeleted: true,
          saveTtl: false,
          cacheRemovedChats: true,
        }),
      },
    });
    const snap = presetSnapshotFromSettings(privacy, "slot-a", "account");
    expect(computePrivacyPresetId(snap, "account")).toBe("stealth");
    // Normal preset in account scope must NOT write shredBeforeDelete or ghostStories.
    const writes = getPresetWrites(snap, "normal", "account");
    expect(writes.map((w) => w.key)).not.toContain("shredBeforeDelete");
    expect(writes.map((w) => w.key)).not.toContain("ghostStories");
    expect(writes.map((w) => w.key).sort()).toEqual([
      "cacheRemovedChats",
      "ghostOnline",
      "ghostRead",
      "ghostTyping",
      "saveDeleted",
    ]);
  });

  it("never includes ghostStories in preset diffs or writes", () => {
    const privacy = makeSettings({ ghostStories: true, ghostRead: true });
    const snap = presetSnapshotFromSettings(privacy, "slot-a", "global");
    for (const def of PRIVACY_PRESET_DEFS) {
      expect(diffPrivacyPreset(snap, def.id, "global").map((c) => c.key)).not.toContain("ghostStories");
    }
  });

  it("applyPresetToProfile preserves markReadAfterSend and spoilerChatIds", () => {
    const base = makeProfile({ markReadAfterSend: true, spoilerChatIds: [7, 8] });
    const next = applyPresetToProfile(base, "stealth");
    expect(next.ghostRead).toBe(true);
    expect(next.ghostTyping).toBe(true);
    expect(next.ghostOnline).toBe(true);
    expect(next.saveDeleted).toBe(true);
    expect(next.saveTtl).toBe(false);
    expect(next.cacheRemovedChats).toBe(true);
    expect(next.markReadAfterSend).toBe(true);
    expect(next.spoilerChatIds).toEqual([7, 8]);
  });
});

describe("diffResetToDefault", () => {
  it("lists every field that will change when resetting account override to global defaults", () => {
    const privacy = makeSettings({
      ghostRead: false,
      ghostTyping: true,
      ghostOnline: false,
      saveDeleted: false,
      accountPrivacy: {
        "slot-a": makeProfile({
          ghostRead: true,
          ghostTyping: true,
          ghostOnline: true,
          saveDeleted: true,
          spoilerChatIds: [1, 2],
        }),
      },
      spoilerChatsBySlot: { "slot-a": [2, 3] },
    });
    const diff = diffResetToDefault(privacy, "slot-a");
    expect(diff.hasOverride).toBe(true);
    expect(diff.spoilerCount).toBe(3);
    expect(diff.changes.map((c) => c.key)).toEqual(["ghostRead", "ghostOnline", "saveDeleted"]);
    expect(diff.changes[0]).toMatchObject({ key: "ghostRead", from: true, to: false });
    expect(diff.changes[2]).toMatchObject({ key: "saveDeleted", from: true, to: false });
  });

  it("returns empty diff when account has no override or slot is invalid", () => {
    const privacy = makeSettings({ ghostRead: true });
    expect(diffResetToDefault(privacy, "slot-b")).toEqual({
      hasOverride: false,
      validSlot: true,
      spoilerCount: 0,
      changes: [],
    });
    expect(diffResetToDefault(privacy, "../bad")).toEqual({
      hasOverride: false,
      validSlot: false,
      spoilerCount: 0,
      changes: [],
    });
  });
});

describe("atomic patch builders (Bug #2)", () => {
  it("buildPresetPatch emits only preset-owned account fields and never markReadAfterSend or global fields", () => {
    expect(buildPresetPatch("normal")).toEqual({
      ghostRead: false,
      ghostTyping: false,
      ghostOnline: false,
      saveDeleted: false,
      saveTtl: false,
      cacheRemovedChats: false,
    });
    expect(buildPresetPatch("stealth")).toEqual({
      ghostRead: true,
      ghostTyping: true,
      ghostOnline: true,
      saveDeleted: true,
      saveTtl: false,
      cacheRemovedChats: true,
    });
    expect(buildPresetPatch("max")).toEqual({
      ghostRead: true,
      ghostTyping: true,
      ghostOnline: true,
      saveDeleted: true,
      saveTtl: true,
      cacheRemovedChats: true,
    });
    for (const id of ["normal", "stealth", "max"] as const) {
      const p = buildPresetPatch(id);
      expect("markReadAfterSend" in p).toBe(false);
      expect("shredBeforeDelete" in p).toBe(false);
      expect("ghostStories" in p).toBe(false);
    }
  });

  it("buildTriplePatch emits only triple keys that differ from targetEnabled", () => {
    expect(
      buildTriplePatch({ ghostRead: true, ghostTyping: false, ghostOnline: true }, true),
    ).toEqual({ ghostTyping: true });
    expect(
      buildTriplePatch({ ghostRead: true, ghostTyping: true, ghostOnline: false }, false),
    ).toEqual({ ghostRead: false, ghostTyping: false });
  });

  it("buildExplicitTriplePatch and buildGlobalPresetPatch return exact target payloads", () => {
    expect(buildExplicitTriplePatch(true)).toEqual({
      ghostRead: true,
      ghostTyping: true,
      ghostOnline: true,
    });
    expect(buildExplicitTriplePatch(false)).toEqual({
      ghostRead: false,
      ghostTyping: false,
      ghostOnline: false,
    });
    expect(buildGlobalPresetPatch("stealth")).toEqual({
      ghostRead: true,
      ghostTyping: true,
      ghostOnline: true,
      saveDeleted: true,
      saveTtl: false,
      cacheRemovedChats: true,
      shredBeforeDelete: false,
    });
    expect("ghostStories" in buildGlobalPresetPatch("normal")).toBe(false);
  });
});

describe("G3/G2/G5 pure helpers", () => {
  it("resolveGhostEditorTarget resolves collapsed->activeSlot, expanded global->global, expanded account->selectedSlot", () => {
    const privacy = makeSettings({
      accountPrivacy: {
        "slot-a": makeProfile({ ghostRead: true }),
      },
    });
    // Loading
    expect(
      resolveGhostEditorTarget({
        privacy: null,
        cardExpanded: false,
        ghostScope: "account",
        activeSlot: "slot-a",
        selectedSlot: "slot-b",
      }).kind,
    ).toBe("loading");

    // Collapsed -> always activeSlot (A), never previously selected dropdown B
    expect(
      resolveGhostEditorTarget({
        privacy,
        cardExpanded: false,
        ghostScope: "account",
        activeSlot: "slot-a",
        selectedSlot: "slot-b",
      }),
    ).toEqual({ kind: "account", slot: "slot-a", hasOverride: true, valid: true });

    // Expanded on global tab -> always global even when activeSlot A has override
    expect(
      resolveGhostEditorTarget({
        privacy,
        cardExpanded: true,
        ghostScope: "global",
        activeSlot: "slot-a",
        selectedSlot: "slot-a",
      }),
    ).toEqual({ kind: "global", slot: null, hasOverride: false, valid: true });

    // Expanded on account tab -> selected B even without override
    expect(
      resolveGhostEditorTarget({
        privacy,
        cardExpanded: true,
        ghostScope: "account",
        activeSlot: "slot-a",
        selectedSlot: "slot-b",
      }),
    ).toEqual({ kind: "account", slot: "slot-b", hasOverride: false, valid: true });
  });

  it("formatMaskedAccountLabel never leaks real names or Telegram slot IDs under streamer mode", () => {
    const accounts = [
      { slot: "1234567", name: "Secret Name", username: "secret_u" },
      { slot: "7654321", name: "Second Person", username: "second_u" },
    ];
    expect(formatMaskedAccountLabel("1234567", accounts, true)).toBe("Аккаунт 1");
    expect(formatMaskedAccountLabel("7654321", accounts, true)).toBe("Аккаунт 2");
    expect(formatMaskedAccountLabel("1234567", accounts, false)).toBe("Secret Name");
    expect(formatMaskedAccountLabel("9999999", [], true)).toBe("Аккаунт 1");
    expect(formatMaskedAccountLabel("9999999", [], true)).not.toContain("9999999");
  });

  it("tracks bidirectional overlapping field busy locks per target independently", () => {
    let map = addBusyFields({}, "global", ["ghostRead"]);
    expect(isFieldBusy(map, "global", "ghostRead")).toBe(true);
    expect(isFieldBusy(map, "global", "ghostTyping")).toBe(false);
    expect(isAnyFieldBusy(map, "global", presetOwnedFields("stealth", "global"))).toBe(true);
    expect(isAnyFieldBusy(map, "slot-b", presetOwnedFields("stealth", "account"))).toBe(false);
    map = removeBusyFields(map, "global", ["ghostRead"]);
    expect(isFieldBusy(map, "global", "ghostRead")).toBe(false);
    expect(Object.keys(map)).toEqual([]);
  });

  it("ALL_ACCOUNT_PRIVACY_LOCK_FIELDS covers every boolean key on AccountPrivacyProfile", () => {
    expect([...ALL_ACCOUNT_PRIVACY_LOCK_FIELDS].sort()).toEqual([
      "cacheRemovedChats",
      "ghostOnline",
      "ghostRead",
      "ghostTyping",
      "markReadAfterSend",
      "saveDeleted",
      "saveTtl",
    ]);
  });
});
