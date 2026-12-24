import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import mentionMarkupVectors from "./test-setup/mentionMarkupVectors.json";
import {
  protectedMentionRanges,
  commitGroupMentionCooldown,
  expandGroupMentions,
  findCooldownTriggerWait,
  hasUnprotectedAllMention,
  loadGroupMentions,
  parseUsernames,
  replaceUnprotectedAllMentions,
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

  it("keeps outgoing markup entities protected (shared native/parser vectors)", () => {
    for (const { raw, protected: expected } of mentionMarkupVectors) {
      const ranges = protectedMentionRanges(raw);
      const actual = [...raw.matchAll(/@all/g)].map(({ index }) =>
        ranges.some(([from, to]) => from <= index && index + 4 <= to),
      );
      expect(actual, raw).toEqual(expected);
    }
    // Additional protection the composer has historically offered.
    for (const text of ["``literal @all``", "~~~\n@all\n~~~", "```\n@all"]) {
      expect(hasUnprotectedAllMention(text), text).toBe(false);
    }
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

  it("ignores @all inside fenced code, tilde fences, inline code, links, and URLs (#12)", () => {
    expect(hasUnprotectedAllMention("`ping @all`")).toBe(false);
    expect(hasUnprotectedAllMention("```\n@all\n```")).toBe(false);
    expect(hasUnprotectedAllMention("~~~\n@all\n~~~")).toBe(false);
    expect(hasUnprotectedAllMention("https://example.com/@all")).toBe(false);
    expect(hasUnprotectedAllMention("mailto:a@all.com")).toBe(false);
    expect(hasUnprotectedAllMention("[docs](https://example.com/a?x=@all)")).toBe(false);
    expect(hasUnprotectedAllMention("[@all](https://example.com)")).toBe(false);
    expect(hasUnprotectedAllMention("Привет `@all`, реально @all!")).toBe(true);
    expect(replaceUnprotectedAllMentions("`code @all` и @all и ещё @all", "@ivan @olga")).toBe(
      "`code @all` и @ivan @olga и ещё ",
    );
  });

  it("respects Unicode combining marks as word characters (#14)", () => {
    const config: GroupMentionsConfig = {
      enabled: true,
      groupsOnly: true,
      groups: [
        { id: "cafe", trigger: "cafe", usernames: ["alice"], cooldownSec: 0, enabled: true },
        { id: "ru", trigger: "все", usernames: ["ivan"], cooldownSec: 0, enabled: true },
      ],
    };
    expect(expandGroupMentions("cafe\u0301 is open", "group", config, 1000).expanded).toBe(false);
    expect(expandGroupMentions("a\u0301cafe is open", "group", config, 1000).expanded).toBe(false);
    expect(expandGroupMentions("все\u0308 и все\u0301м", "group", config, 1000).expanded).toBe(false);
    expect(expandGroupMentions("cafe and все!", "group", config, 1000).text).toBe("@alice and @ivan!");
    expect(hasUnprotectedAllMention("@all\u0301")).toBe(false);
    expect(hasUnprotectedAllMention("a\u0301@all")).toBe(false);
  });

  it("commits cooldown separately only when accepted and respects protected ranges (#13)", () => {
    saveGroupMentions({
      enabled: true,
      groupsOnly: true,
      groups: [
        { id: "g1", trigger: "team", usernames: ["alice"], cooldownSec: 30, enabled: true },
      ],
    });
    const config = loadGroupMentions();
    const res = expandGroupMentions("hi team", "group", config, 100_000);
    expect(res.expanded).toBe(true);
    // Before commit, storage still has no cooldown so retries keep expanding.
    expect(loadGroupMentions().groups[0].lastUsedAt).toBeUndefined();
    expect(findCooldownTriggerWait("hi team", "group", loadGroupMentions(), 105_000)).toBe(0);

    commitGroupMentionCooldown(res.triggeredIds, 100_000);
    const after = loadGroupMentions();
    expect(after.groups[0].lastUsedAt).toBe(100_000);
    expect(findCooldownTriggerWait("`team`", "group", after, 105_000)).toBe(0);
    expect(findCooldownTriggerWait("hi team", "group", after, 105_000)).toBe(25);
  });

  it("matches Rust linkFormatDepth when formatting delimiters cross link brackets", () => {
    const config: GroupMentionsConfig = {
      enabled: true,
      groupsOnly: true,
      groups: [
        { id: "g1", trigger: "team", usernames: ["alice"], cooldownSec: 0, enabled: true },
      ],
    };

    // Case 1: outer ** closes inside pending [label, canceling the link; @all is plain text.
    const crossedClose = "**bold [label** @all](https://example.com)";
    expect(hasUnprotectedAllMention(crossedClose)).toBe(true);
    expect(expandGroupMentions(crossedClose.replace("@all", "team"), "group", config, 1000).expanded).toBe(true);

    // Case 2: unclosed ** inside [, so ]( does not close the link; @all is plain text.
    const unclosedInner = "[bold **@all](https://example.com)";
    expect(hasUnprotectedAllMention(unclosedInner)).toBe(true);
    expect(expandGroupMentions(unclosedInner.replace("@all", "team"), "group", config, 1000).expanded).toBe(true);

    // Case 3: ]( inside **...** is literal; **...** stays open and protects @all as a Bold entity.
    const boldAcrossLink = "[bold **label](https://example.com) @all **after**";
    expect(hasUnprotectedAllMention(boldAcrossLink)).toBe(false);
    expect(expandGroupMentions(boldAcrossLink.replace("@all", "team"), "group", config, 1000).expanded).toBe(false);
  });
});
