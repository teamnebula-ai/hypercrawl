import { describe, expect, it } from "vitest";
import { looksLikeChallengeText, looksLikeDataBlob, MIN_CONTENT_CHARS, returnedTextVerdict, visibleText } from "./block-text.js";

// Synthetic shapes only: generic wording of the kind challenge and denial pages use.
const CHALLENGES = [
  "# Just a moment...\n\nChecking your browser before accessing shop.example.com.\n\nThis process is automatic.",
  "Verifying you are human. This may take a few seconds.\n\nshop.example.com needs to review the security of your connection before proceeding.",
  "# Access Denied\n\nYou don't have permission to access \"http://shop.example.com/\" on this server.\n\nReference #18.abc123",
  "## Robot or human?\n\nActivate and hold the button to confirm that you're human. Thank you!\n\nPress & Hold",
  "# Pardon Our Interruption\n\nAs you were browsing something about your browser made us think you were a bot.",
  "Sorry, you have been blocked\n\nYou are unable to access example.com\n\nRay ID: 0000000000",
  "Please enable JavaScript and cookies to continue",
  "# 403 Forbidden\n\nnginx",
  "429 Too Many Requests",
  "Our systems have detected unusual traffic from your computer network. Please complete the CAPTCHA below.",
];

const ARTICLE = [
  "# How bread rises",
  "",
  "Yeast eats sugars in the dough and releases carbon dioxide, which is trapped by the gluten network and makes the loaf expand.",
  "Warm water speeds this up; cold proofing in a refrigerator slows it down and develops more flavour over a day or two.",
  "Bakers judge readiness by the poke test: a gentle press that springs back slowly means the dough is ready for the oven.",
  "",
  "[Recipes](https://news.example.com/recipes) [About](https://news.example.com/about)",
].join("\n");

describe("visibleText", () => {
  it("drops images, link targets, bare URLs and markdown syntax", () => {
    expect(visibleText("# Title\n\n![alt](https://x.example.com/a.png) [Read more](https://x.example.com/a) see https://x.example.com/b **bold**")).toBe(
      "Title Read more see bold",
    );
  });
});

describe("looksLikeChallengeText", () => {
  it.each(CHALLENGES)("flags challenge / denied / interstitial text: %s", (md) => {
    expect(looksLikeChallengeText(md)).toBe(true);
  });

  it("does not flag a real article", () => {
    expect(looksLikeChallengeText(ARTICLE)).toBe(false);
  });

  it("does not flag a reference page that explains a status code", () => {
    const doc = "# 429 Too Many Requests\n\nThe 429 status code means the client sent too many requests in a given time. " + "Servers may include a Retry-After header saying how long to wait. ".repeat(20);
    expect(looksLikeChallengeText(doc)).toBe(false);
  });

  it("does not flag a long real page that mentions a captcha far below its opening", () => {
    const long = ARTICLE + "\n\n" + "More paragraphs about baking and ovens and flour types. ".repeat(80) + "\n\nThe comment form uses a captcha.";
    expect(looksLikeChallengeText(long)).toBe(false);
  });

  it("still flags challenge wording at the top of a long page", () => {
    const long = "# Just a moment...\n\nChecking your browser.\n\n" + "filler words for a long page ".repeat(200);
    expect(looksLikeChallengeText(long)).toBe(true);
  });
});

describe("looksLikeDataBlob", () => {
  it("flags an embedded JSON state object returned as content, whole or cut off", () => {
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < 30; i++) obj[`key${i}`] = { name: `v${i}`, on: true };
    const json = JSON.stringify(obj);
    expect(looksLikeDataBlob(json)).toBe(true);
    expect(looksLikeDataBlob(json.slice(0, json.length - 7))).toBe(true);
  });
  it("does not flag prose", () => {
    expect(looksLikeDataBlob(ARTICLE)).toBe(false);
  });
});

describe("returnedTextVerdict", () => {
  it("content for a real page with enough visible text", () => {
    expect(visibleText(ARTICLE).length).toBeGreaterThanOrEqual(MIN_CONTENT_CHARS);
    expect(returnedTextVerdict(ARTICLE)).toBe("content");
  });
  it("challenge before anything else", () => {
    expect(returnedTextVerdict(CHALLENGES[0]!)).toBe("challenge");
  });
  it("thin for a shell below the minimum", () => {
    expect(returnedTextVerdict("# Explore\n\nNo recent searches\n\nOnly available when logged in.\n\n[Posts](/explore)")).toBe("thin");
  });
  it("empty for null or whitespace", () => {
    expect(returnedTextVerdict(null)).toBe("empty");
    expect(returnedTextVerdict("  \n")).toBe("empty");
  });
  it("data-blob for a JSON state object", () => {
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < 40; i++) obj[`k${i}`] = `value number ${i}`;
    expect(returnedTextVerdict(JSON.stringify(obj))).toBe("data-blob");
  });
});
