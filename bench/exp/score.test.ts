import { describe, expect, it } from "vitest";
import type { ArmResult, ExpGold } from "./types.js";
import { fuzzyContains, matchesNumeric, normalise, scorePage } from "./score.js";

function gold(over: Partial<ExpGold> = {}): ExpGold {
  return {
    pageId: "p1",
    url: "https://shop.example.com/item/1",
    split: "holdout",
    stratum: "product",
    labelledHash: "h",
    block: { blocked: false },
    read: {
      key: ["The quick brown fox jumps over the lazy dog.", "Free shipping on orders over fifty dollars.", "Returns accepted within thirty days."],
      boilerplate: "Subscribe to our newsletter",
    },
    data: { needle: "SKU-12345", expectSuccess: true },
    extract: { fields: { price: "$1,299.00", title: "Acme Widget" } },
    status: { block: "agreed", read: "agreed", data: "adjudicated", extract: "agreed" },
    labellers: ["sonnet", "haiku"],
    ...over,
  };
}

const GOOD_MD = `# Acme

The **quick** brown fox jumps over the _lazy_ dog.

> Free shipping on orders over fifty dollars.

Returns accepted within [thirty days](https://x.test/returns).
`;

function arm(over: Partial<ArmResult> = {}): ArmResult {
  return {
    arm: "B-branch",
    round: 1,
    pageId: "p1",
    url: "https://shop.example.com/item/1",
    startedAt: "2026-12-13T00:00:00Z",
    blocked: false,
    markdown: GOOD_MD,
    data: { claimedSuccess: true, payload: '{"sku":"sku-12345"}' },
    fields: { price: "1299", title: "acme widget" },
    latencyMs: 100,
    browserSeconds: 0,
    bytesFetched: 10,
    path: ["fetch"],
    ...over,
  };
}

describe("normalise", () => {
  it("lowercases, strips markdown, unifies quotes and dashes, collapses whitespace", () => {
    expect(normalise("## **Hello**   `World`\n> it’s “fine” — ok [link text](http://a.b) ![alt](x.png)")).toBe(
      'hello world it\'s "fine" - ok link text alt',
    );
  });
});

describe("fuzzyContains", () => {
  it("substring after normalisation", () => {
    expect(fuzzyContains("Say **Hello,  World** now", "hello, world")).toBe(true);
  });
  it("accepts >= 90% of tokens in order within a 1.5x window", () => {
    const sentence = "one two three four five six seven eight nine ten"; // 10 tokens
    const doc = "intro one two three four five six seven eight nine outro";
    expect(fuzzyContains(doc, sentence)).toBe(true); // 9/10, last missing
    const doc2 = "one two three four five six seven eight";
    expect(fuzzyContains(doc2, sentence)).toBe(false); // 8/10
  });
  it("requires order and a bounded window", () => {
    const sentence = "one two three four five six seven eight nine ten";
    expect(fuzzyContains("ten nine eight seven six five four three two one", sentence)).toBe(false);
    const spread = "one " + "x ".repeat(40) + "two three four five six seven eight nine ten";
    expect(fuzzyContains(spread, sentence)).toBe(true); // 'one' missing from window still gives 9/10
    const wide = "one two three four five six seven " + "x ".repeat(40) + "eight nine ten";
    expect(fuzzyContains(wide, sentence)).toBe(false);
  });
  it("does not match unrelated text", () => {
    expect(fuzzyContains("nothing relevant here", "completely different sentence about foxes")).toBe(false);
  });
});

describe("matchesNumeric", () => {
  it("is price tolerant", () => {
    expect(matchesNumeric("$1,299.00", "1299")).toBe(true);
    expect(matchesNumeric("USD 1299", "$1,299.00")).toBe(true);
    expect(matchesNumeric("$1,299.00", "$1,299.99")).toBe(false);
    expect(matchesNumeric("Acme", "Acme")).toBe(false);
  });
});

describe("scorePage: eligibility", () => {
  it("scores only agreed/adjudicated tasks", () => {
    const g = gold({ status: { block: "agreed", read: "excluded:ambiguous", data: "adjudicated" } });
    const s = scorePage(g, arm());
    expect(Object.keys(s.tasks).sort()).toEqual(["block", "data"]);
  });
  it("does not score a task with status but no gold body", () => {
    const g = gold({ extract: undefined });
    expect(scorePage(g, arm()).tasks.extract).toBeUndefined();
  });
});

describe("scorePage: block", () => {
  it("correct when call matches gold", () => {
    expect(scorePage(gold(), arm({ blocked: false })).tasks.block).toMatchObject({ correct: true, noSignal: false, confidentWrong: false });
    expect(scorePage(gold({ block: { blocked: true } }), arm({ blocked: true })).tasks.block?.correct).toBe(true);
  });
  it("wrong call is confident wrong", () => {
    expect(scorePage(gold(), arm({ blocked: true })).tasks.block).toMatchObject({ correct: false, confidentWrong: true });
  });
  it("null = no-signal, excluded from success", () => {
    const s = scorePage(gold(), arm({ blocked: null }));
    expect(s.tasks.block).toMatchObject({ noSignal: true, correct: false, confidentWrong: false });
  });
});

describe("scorePage: read", () => {
  it("correct when all key sentences present despite markdown syntax", () => {
    const t = scorePage(gold(), arm()).tasks.read!;
    expect(t.correct).toBe(true);
    expect(t.boilerplatePresent).toBe(false);
  });
  it("wrong when one key sentence missing; confident wrong since markdown was returned", () => {
    const md = GOOD_MD.replace("Returns accepted within [thirty days](https://x.test/returns).", "nothing");
    const t = scorePage(gold(), arm({ markdown: md })).tasks.read!;
    expect(t).toMatchObject({ correct: false, confidentWrong: true });
  });
  it("reports boilerplate present (informational, does not affect correctness)", () => {
    const t = scorePage(gold(), arm({ markdown: GOOD_MD + "\nSubscribe to our **newsletter**\n" })).tasks.read!;
    expect(t.correct).toBe(true);
    expect(t.boilerplatePresent).toBe(true);
  });
  it("null markdown is wrong but not confident wrong", () => {
    expect(scorePage(gold(), arm({ markdown: null })).tasks.read).toMatchObject({ correct: false, confidentWrong: false });
  });
});

describe("scorePage: data", () => {
  it("correct when success claimed and needle in payload", () => {
    expect(scorePage(gold(), arm()).tasks.data).toMatchObject({ correct: true, confidentWrong: false });
  });
  it("confident wrong when success claimed but needle missing", () => {
    const t = scorePage(gold(), arm({ data: { claimedSuccess: true, payload: "nothing" } })).tasks.data!;
    expect(t).toMatchObject({ correct: false, confidentWrong: true });
  });
  it("honest failure when success expected is wrong but not confident", () => {
    const t = scorePage(gold(), arm({ data: { claimedSuccess: false, payload: "" } })).tasks.data!;
    expect(t).toMatchObject({ correct: false, confidentWrong: false });
  });
  it("expectSuccess=false: claiming failure is correct, claiming success is confident wrong", () => {
    const g = gold({ data: { needle: "x", expectSuccess: false } });
    expect(scorePage(g, arm({ data: { claimedSuccess: false, payload: "" } })).tasks.data).toMatchObject({ correct: true });
    expect(scorePage(g, arm({ data: { claimedSuccess: true, payload: "x" } })).tasks.data).toMatchObject({ correct: false, confidentWrong: true });
  });
  it("finds a needle with quotes or a backslash inside a JSON payload (string values, not escaped JSON)", () => {
    const g = gold({ data: { needle: 'Behind "Hello World" on Linux', expectSuccess: true } });
    const payload = JSON.stringify({ match: 'Behind "Hello World" on Linux', text: "x" });
    const t = scorePage(g, arm({ data: { claimedSuccess: true, payload } })).tasks.data!;
    expect(t).toMatchObject({ correct: true, confidentWrong: false, needleReturned: true });
    const g2 = gold({ data: { needle: 'Waist 3.5"', expectSuccess: true } });
    const nested = JSON.stringify({ items: [{ size: 'Waist 3.5"' }], path: "C:\\x" });
    expect(scorePage(g2, arm({ data: { claimedSuccess: true, payload: nested } })).tasks.data).toMatchObject({ correct: true });
  });
  it("a JSON payload still fails when no string value holds the needle", () => {
    const g = gold({ data: { needle: 'Behind "Hello World" on Linux', expectSuccess: true } });
    const payload = JSON.stringify({ match: "Behind Hello World", text: "on Linux" });
    expect(scorePage(g, arm({ data: { claimedSuccess: true, payload } })).tasks.data).toMatchObject({ correct: false, confidentWrong: true });
  });
  it("null data is wrong, not confident", () => {
    expect(scorePage(gold(), arm({ data: null })).tasks.data).toMatchObject({ correct: false, confidentWrong: false });
  });
});

describe("scorePage: extract", () => {
  it("per-field correct / wrong / abstained; numeric tolerant", () => {
    const t = scorePage(gold(), arm({ fields: { price: "1299", title: "Other" } })).tasks.extract!;
    expect(t.fields).toEqual({ correct: 1, wrong: 1, abstained: 0 });
    expect(t).toMatchObject({ correct: false, confidentWrong: true });
  });
  it("missing or empty fields abstain; abstaining is not confident wrong", () => {
    const t = scorePage(gold(), arm({ fields: { price: "$1,299.00", title: "" } })).tasks.extract!;
    expect(t.fields).toEqual({ correct: 1, wrong: 0, abstained: 1 });
    expect(t).toMatchObject({ correct: false, confidentWrong: false });
  });
  it("empty fields abstain on all; all correct passes the task (null fields = no signal, see below)", () => {
    expect(scorePage(gold(), arm({ fields: {} })).tasks.extract!.fields).toEqual({ correct: 0, wrong: 0, abstained: 2 });
    expect(scorePage(gold(), arm()).tasks.extract).toMatchObject({ correct: true });
  });
});

describe("scorePage: errors and page success", () => {
  it("error/timeout counts every scored task as wrong, flagged errored, never excluded", () => {
    const s = scorePage(gold(), arm({ error: "timeout after 30000ms", blocked: false }));
    for (const k of ["block", "read", "data", "extract"] as const) {
      expect(s.tasks[k]).toMatchObject({ correct: false, errored: true, noSignal: false, confidentWrong: false });
    }
    expect(s.errored).toBe(true);
    expect(s.pageSuccess).toBe(false);
  });
  it("page success = all scored, non-no-signal tasks correct", () => {
    expect(scorePage(gold(), arm()).pageSuccess).toBe(true);
    expect(scorePage(gold(), arm({ blocked: null })).pageSuccess).toBe(true); // block excluded
    expect(scorePage(gold(), arm({ markdown: "x" })).pageSuccess).toBe(false);
  });
  it("pageSuccess is null when nothing is scored", () => {
    expect(scorePage(gold({ status: {} }), arm()).pageSuccess).toBeNull();
  });
  it("carries identity and host", () => {
    const s = scorePage(gold(), arm({ round: 2, arm: "A-main" }));
    expect(s).toMatchObject({ pageId: "p1", arm: "A-main", round: 2, host: "shop.example.com", stratum: "product" });
  });
});

describe("scorer: arms without the signal (Phase 5 run)", () => {
  it("extract is no-signal when the arm returns no fields at all", () => {
    const s = scorePage(gold(), arm({ fields: null }));
    expect(s.tasks.extract?.noSignal).toBe(true);
    expect(s.tasks.extract?.correct).toBe(false);
  });
  it("extract with an empty fields object is still scored (abstained)", () => {
    const s = scorePage(gold(), arm({ fields: {} }));
    expect(s.tasks.extract?.noSignal).toBe(false);
    expect(s.tasks.extract?.fields?.abstained).toBe(2);
  });
  it("data reports needleReturned when the needle is in the markdown but success was not claimed", () => {
    const s = scorePage(gold(), arm({ markdown: "Item SKU-12345 in stock", data: { claimedSuccess: false, payload: "" } }));
    expect(s.tasks.data?.correct).toBe(false);
    expect(s.tasks.data?.needleReturned).toBe(true);
  });
  it("data needleReturned is false when the needle is nowhere", () => {
    const s = scorePage(gold(), arm({ markdown: "nothing here", data: { claimedSuccess: false, payload: "" } }));
    expect(s.tasks.data?.needleReturned).toBe(false);
  });
  it("data needleReturned is undefined when gold expects no success", () => {
    const g = gold({ data: { needle: "SKU-12345", expectSuccess: false } });
    const s = scorePage(g, arm({ markdown: "SKU-12345", data: { claimedSuccess: false, payload: "" } }));
    expect(s.tasks.data?.needleReturned).toBeUndefined();
  });
});

describe("scorePage: browser-readable block scoring (secondary)", () => {
  const blockedGold = () => gold({ block: { blocked: true } });
  const REAL = [
    "# Acme Widget",
    "",
    "The Acme Widget is a hand-finished steel widget for workshop benches, sold in three sizes with a ten-year warranty.",
    "Each widget is tested before shipping, and spare parts are listed on the support page for every model we have made.",
    "Customers use it for clamping, holding and measuring; reviews mention the smooth thread and the solid base plate.",
  ].join("\n");
  const CHALLENGE = "# Just a moment...\n\nChecking your browser before accessing shop.example.com.";

  it("default and explicit strict scoring are identical, and add no fields", () => {
    for (const r of [arm({ blocked: false, markdown: REAL }), arm({ blocked: true }), arm({ blocked: null }), arm({ blocked: false, markdown: CHALLENGE })]) {
      for (const g of [blockedGold(), gold()]) {
        const a = scorePage(g, r);
        expect(scorePage(g, r, { blockScoring: "strict" })).toEqual(a);
        expect(a.tasks.block).not.toHaveProperty("returnedText");
      }
    }
    const strict = scorePage(blockedGold(), arm({ blocked: false, markdown: REAL })).tasks.block!;
    expect(strict).toMatchObject({ correct: false, confidentWrong: true });
  });

  it("gold blocked, arm open, real content returned: correct", () => {
    const t = scorePage(blockedGold(), arm({ blocked: false, markdown: REAL }), { blockScoring: "browser-readable" }).tasks.block!;
    expect(t).toMatchObject({ correct: true, confidentWrong: false, returnedText: "content" });
  });

  it("gold blocked, arm open, challenge text returned: wrong and confidently wrong", () => {
    const t = scorePage(blockedGold(), arm({ blocked: false, markdown: CHALLENGE }), { blockScoring: "browser-readable" }).tasks.block!;
    expect(t).toMatchObject({ correct: false, confidentWrong: true, returnedText: "challenge" });
  });

  it("gold blocked, arm open, thin or missing text: unchanged (wrong, confidently wrong)", () => {
    for (const markdown of ["# Explore\n\nOnly available when logged in.", null]) {
      const t = scorePage(blockedGold(), arm({ blocked: false, markdown }), { blockScoring: "browser-readable" }).tasks.block!;
      expect(t).toMatchObject({ correct: false, confidentWrong: true });
    }
  });

  it("every other case is unchanged", () => {
    const cases = [
      [blockedGold(), arm({ blocked: true })],
      [blockedGold(), arm({ blocked: null })],
      [gold(), arm({ blocked: false, markdown: REAL })],
      [gold(), arm({ blocked: true, markdown: REAL })],
      [blockedGold(), arm({ blocked: false, markdown: REAL, error: "timeout" })],
    ] as const;
    for (const [g, r] of cases) {
      expect(scorePage(g, r, { blockScoring: "browser-readable" }).tasks.block).toEqual(scorePage(g, r).tasks.block);
    }
  });

  it("page success follows the rescored block task", () => {
    const g = gold({ block: { blocked: true }, status: { block: "agreed" } });
    expect(scorePage(g, arm({ blocked: false, markdown: REAL })).pageSuccess).toBe(false);
    expect(scorePage(g, arm({ blocked: false, markdown: REAL }), { blockScoring: "browser-readable" }).pageSuccess).toBe(true);
  });
});
