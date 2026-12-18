import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  expandGroupMentions,
  loadGroupMentions,
  parseUsernames,
  saveGroupMentions,
  type GroupMentionsConfig,
} from "./groupMentions";

describe("groupMentions", () => {
  const store = new Map<string, string>();

  beforeEach(() => {
    store.clear();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("distinguishes denied storage from a successfully saved default configuration", () => {
    const initial = loadGroupMentions();
    vi.stubGlobal("localStorage", { setItem() { throw new Error("denied"); } });
    expect(saveGroupMentions(initial)).toBeNull();
    expect(loadGroupMentions()).toEqual(initial);
  });

  it("parses, cleans, and deduplicates usernames", () => {
    expect(
      parseUsernames("@Alice, https://t.me/bob; @alice\ncharlie_1 x"),
    ).toEqual(["Alice", "bob", "charlie_1"]);
  });

  it("loads and saves sanitized config in localStorage", () => {
    const saved = saveGroupMentions({
      enabled: true,
      groupsOnly: true,
      groups: [
        {
          id: "g1",
          trigger: "команда",
          usernames: ["@ivan", "olga"],
          cooldownSec: 60,
          enabled: true,
        },
        {
          id: "",
          trigger: "invalid",
          usernames: ["ivan"],
          cooldownSec: -5,
          enabled: true,
        },
      ],
    });
    const loaded = loadGroupMentions();
    expect(saved).toEqual(loaded);
    expect(loaded.groups).toHaveLength(1);
    expect(loaded.groups[0].usernames).toEqual(["ivan", "olga"]);
  });

  it("expands Cyrillic and Latin triggers at word boundaries, skipping @ and / prefixes", () => {
    const config: GroupMentionsConfig = {
      enabled: true,
      groupsOnly: true,
      groups: [
        { id: "ru", trigger: "всем", usernames: ["ivan", "anna"], cooldownSec: 30, enabled: true },
        { id: "en", trigger: "team", usernames: ["alice", "bob"], cooldownSec: 30, enabled: true },
      ],
    };

    // Cyrillic word boundary: expands "всем" but not "совсем" or "@всем" or "/всем"
    const r1 = expandGroupMentions("Привет всем! Совсем забыл @всем /всем", "group", config, 100_000);
    expect(r1.expanded).toBe(true);
    expect(r1.text).toBe("Привет @ivan @anna! Совсем забыл @всем /всем");
    expect(r1.triggeredIds).toEqual(["ru"]);

    // Respects cooldown on subsequent call before 30s
    const r2 = expandGroupMentions("всем привет", "group", r1.config, 110_000);
    expect(r2.expanded).toBe(false);
    expect(r2.text).toBe("всем привет");

    // Cooldown expired after 30s, Latin trigger expands while "steam" is untouched
    const r3 = expandGroupMentions("Hey team, steam is down", "group", r1.config, 130_000);
    expect(r3.expanded).toBe(true);
    expect(r3.text).toBe("Hey @alice @bob, steam is down");

    // Respects groupsOnly when in a DM ("user")
    const dm = expandGroupMentions("всем привет", "user", config, 200_000);
    expect(dm.expanded).toBe(false);
    expect(dm.text).toBe("всем привет");
  });
});
