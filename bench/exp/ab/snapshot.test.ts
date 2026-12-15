import { describe, expect, it } from "vitest";
import { approxTokens, findNode, findRef, parseAbJson, parseSnapshot } from "./snapshot.js";

// Hand-written in the shape agent-browser prints (`snapshot` / `snapshot -i`); no real page.
const SNAP = [
  "- banner",
  "  - navigation \"Primary\" [ref=e1]",
  "    - link \"Home\" [ref=e7]",
  "- heading \"Home\" [level=1, ref=e3]",
  "- textbox \"Post text\" [ref=e4]: hello there",
  "- button \"Add photos\" [ref=e18]",
  "- button \"Post\" [disabled, ref=e5]",
  "- button \"Start a post\" [ref=e9]",
  "- combobox \"Topic\" [expanded=false, ref=e159]: Choose...",
  "  - option \"Choose...\" [selected, ref=e182]",
  "- checkbox \"I agree to be contacted\" [checked=false, ref=e161]",
  "- StaticText \".\"",
  "- link \"Say \\\"hi\\\" now\" [ref=e20]",
  "- generic",
].join("\n");

describe("parseSnapshot", () => {
  const nodes = parseSnapshot(SNAP);

  it("reads role, name, ref, attributes, value and depth per line", () => {
    expect(nodes).toHaveLength(14);
    expect(nodes[0]).toMatchObject({ depth: 0, role: "banner" });
    expect(nodes[0]!.ref).toBeUndefined();
    expect(nodes[1]).toMatchObject({ depth: 1, role: "navigation", name: "Primary", ref: "e1" });
    expect(nodes[2]).toMatchObject({ depth: 2, role: "link", name: "Home", ref: "e7" });
    expect(nodes[3]).toMatchObject({ role: "heading", name: "Home", ref: "e3", attrs: { level: "1" } });
    expect(nodes[4]).toMatchObject({ role: "textbox", name: "Post text", ref: "e4", value: "hello there" });
    expect(nodes[6]).toMatchObject({ role: "button", name: "Post", ref: "e5", attrs: { disabled: true } });
    expect(nodes[8]).toMatchObject({ role: "combobox", value: "Choose...", attrs: { expanded: "false" } });
    expect(nodes[10]).toMatchObject({ role: "checkbox", attrs: { checked: "false" } });
  });

  it("unescapes quotes inside names and ignores blank or foreign lines", () => {
    expect(nodes[12]).toMatchObject({ role: "link", name: 'Say "hi" now', ref: "e20" });
    expect(parseSnapshot("\n✓ Done\n\n- button \"OK\" [ref=e2]\n")).toEqual([
      { depth: 0, role: "button", name: "OK", ref: "e2", attrs: {} },
    ]);
  });
});

describe("findRef", () => {
  const nodes = parseSnapshot(SNAP);

  it("matches role and accessible name exactly (case-insensitive), so 'Post' is not 'Start a post'", () => {
    expect(findRef(nodes, { role: "button", name: "Post" })).toBe("e5");
    expect(findRef(nodes, { role: "button", name: "start a post" })).toBe("e9");
    expect(findRef(nodes, { role: "Textbox", name: "Post text" })).toBe("e4");
  });

  it("can match a name substring when asked, and returns undefined when nothing matches", () => {
    expect(findRef(nodes, { role: "checkbox", name: "agree", substring: true })).toBe("e161");
    expect(findRef(nodes, { role: "button", name: "Share" })).toBeUndefined();
    expect(findRef(nodes, { role: "textbox", name: "Comment" })).toBeUndefined();
  });

  it("can skip disabled elements", () => {
    expect(findRef(nodes, { role: "button", name: "Post", enabledOnly: true })).toBeUndefined();
    expect(findNode(nodes, { role: "button", name: "Post" })?.attrs.disabled).toBe(true);
  });
});

describe("parseAbJson", () => {
  it("reads success, data and error from --json output", () => {
    expect(parseAbJson('{"success":true,"data":{"url":"http://127.0.0.1:1/x"}}')).toEqual({ success: true, data: { url: "http://127.0.0.1:1/x" } });
    expect(parseAbJson('{"success":false,"error":"Element not found"}')).toEqual({ success: false, error: "Element not found" });
  });

  it("treats non-JSON output as a failure that keeps the text", () => {
    expect(parseAbJson("boom")).toEqual({ success: false, error: "unparsed output: boom" });
  });
});

describe("approxTokens", () => {
  it("is characters / 4, rounded up", () => {
    expect(approxTokens(0)).toBe(0);
    expect(approxTokens(1)).toBe(1);
    expect(approxTokens(8)).toBe(2);
    expect(approxTokens(9)).toBe(3);
  });
});
