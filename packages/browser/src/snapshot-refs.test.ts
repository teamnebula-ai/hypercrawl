/**
 * The compact snapshot text (HYPERCRAWL_SNAPSHOT): one line per meaningful node, `@eN`
 * refs on interactive elements, headings and body text kept as text lines, wrappers
 * collapsed, a line cap. Built on compactAriaSnapshot (one tree walker, not two).
 */
import { describe, expect, it } from "vitest";
import { normalizeRef, renderSnapshot, snapshotDiff } from "./snapshot-refs.js";
import { isIrreversibleTarget, looksIrreversibleName, looksLikeCommitName } from "./pacing-auto.js";

const RAW = [
  "- generic [active] [ref=e1]:",
  "  - banner [ref=e2]:",
  "    - navigation \"Primary\" [ref=e3]:",
  "      - list [ref=e4]:",
  "        - listitem [ref=e5]:",
  "          - link \"Home\" [ref=e6] [cursor=pointer]:",
  "            - /url: /home",
  "  - main [ref=e7]:",
  "    - heading \"Place an order\" [level=1] [ref=e8]",
  "    - paragraph [ref=e9]: Orders placed before noon ship the same day.",
  "    - generic [ref=e10]:",
  "      - generic [ref=e11]:",
  "        - text: Quantity",
  "        - spinbutton \"Quantity\" [ref=e12]: \"1\"",
  "    - heading \"Notes\" [level=2] [ref=e13]",
  "    - textbox \"Notes\" [ref=e14]",
  "    - button \"Add to basket\" [ref=e15] [cursor=pointer]",
  "    - button \"Remove\" [disabled] [ref=e16]",
].join("\n");

describe("renderSnapshot", () => {
  it("writes one line per node with @refs on interactive elements and text lines for content", () => {
    const s = renderSnapshot(RAW);
    expect(s.text).toBe([
      'navigation "Primary"',
      '  link "Home" @e6',
      "# Place an order",
      "Orders placed before noon ship the same day.",
      'spinbutton "Quantity" @e12: 1',
      "## Notes",
      'textbox "Notes" @e14',
      'button "Add to basket" @e15',
      'button "Remove" [disabled] @e16',
    ].join("\n"));
    expect(s.lines).toBe(9);
    expect(s.truncated).toBe(false);
    expect(s.elements.map((e) => [e.ref, e.role, e.name])).toEqual([
      ["e6", "link", "Home"],
      ["e12", "spinbutton", "Quantity"],
      ["e14", "textbox", "Notes"],
      ["e15", "button", "Add to basket"],
      ["e16", "button", "Remove"],
    ]);
  });

  it("caps lines and says how many were dropped; refs past the cap are still known", () => {
    const s = renderSnapshot(RAW, { maxLines: 3 });
    expect(s.text.split("\n").slice(0, 3)).toEqual(['navigation "Primary"', '  link "Home" @e6', "# Place an order"]);
    expect(s.text.split("\n")[3]).toBe("… 6 more lines (maxLines=3)");
    expect(s.lines).toBe(3);
    expect(s.totalLines).toBe(9);
    expect(s.truncated).toBe(true);
    expect(s.elements.map((e) => e.ref)).toContain("e16");
  });

  it("an empty page is empty, not an error", () => {
    expect(renderSnapshot("").text).toBe("");
    expect(renderSnapshot("").elements).toEqual([]);
  });
});

describe("normalizeRef", () => {
  it("accepts @eN, eN and frame refs, nothing else", () => {
    expect(normalizeRef("@e12")).toBe("e12");
    expect(normalizeRef("e3")).toBe("e3");
    expect(normalizeRef(" @f1e2 ")).toBe("f1e2");
    expect(normalizeRef("button")).toBeUndefined();
    expect(normalizeRef("")).toBeUndefined();
  });
});

describe("snapshotDiff", () => {
  it("lists added and removed lines (multiset), capped", () => {
    const d = snapshotDiff("a\nb\nb\nc", "a\nb\nd\ne", 1);
    expect(d.removedCount).toBe(2);
    expect(d.addedCount).toBe(2);
    expect(d.removed).toEqual(["b"]);
    expect(d.added).toEqual(["d"]);
    expect(snapshotDiff("x", "x")).toEqual({ added: [], removed: [], addedCount: 0, removedCount: 0 });
  });
});

describe("irreversible targets", () => {
  it("extends the commit-name list with delete, without changing looksLikeCommitName", () => {
    for (const n of ["Submit", "Post", "Send message", "Publish", "Reply", "Comment", "Delete post", "Buy now", "Pay", "Apply"]) {
      expect(looksIrreversibleName(n), n).toBe(true);
    }
    expect(looksLikeCommitName("Delete")).toBe(false);
    for (const n of ["Home", "Next page", "Show more", "Search", ""]) expect(looksIrreversibleName(n), n).toBe(false);
  });

  it("is a commit-named button, link or menu item, or any form submit control", () => {
    expect(isIrreversibleTarget({ role: "button", name: "Post" })).toBe(true);
    expect(isIrreversibleTarget({ role: "link", name: "Delete" })).toBe(true);
    expect(isIrreversibleTarget({ role: "menuitem", name: "Publish" })).toBe(true);
    // A text box labelled "Post text" is where you type, not what commits.
    expect(isIrreversibleTarget({ role: "textbox", name: "Post text" })).toBe(false);
    expect(isIrreversibleTarget({ role: "button", name: "Continue", submitControl: true })).toBe(true);
    expect(isIrreversibleTarget({ role: "button", name: "Show more" })).toBe(false);
  });
});
