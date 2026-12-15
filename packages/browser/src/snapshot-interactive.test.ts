/**
 * Interactive-only snapshot text (HYPERCRAWL_SNAPSHOT, Phase 8 C6): controls with refs and
 * headings, nothing else. Wrappers, landmarks and body text drop out; indentation is
 * flattened; an unnamed control takes its first child text as its name; a control repeated
 * with the same role, name and states is listed once; long names are cut at 80 characters.
 * Refs past the cap (and dropped duplicates) stay resolvable through `elements`.
 */
import { describe, expect, it } from "vitest";
import { renderSnapshot, INTERACTIVE_MAX_LINES } from "./snapshot-refs.js";
import { createRefStepper } from "./ref-steps.js";
import { compactAriaSnapshot } from "./driver.js";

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
  "    - link [ref=e17] [cursor=pointer]:",
  "      - /url: /gifts",
  "      - text: Gift ideas for the holidays",
  "    - link \"Home\" [ref=e18] [cursor=pointer]:",
  "      - /url: /home",
  `    - link "${"A very long promotional link name that keeps going ".repeat(3).trim()}" [ref=e19] [cursor=pointer]:`,
  "      - /url: /promo",
].join("\n");

describe("renderSnapshot interactive", () => {
  it("keeps controls and headings, flattened; drops text and wrappers; names unnamed controls; lists repeats once", () => {
    const s = renderSnapshot(RAW, { interactive: true });
    const long = "A very long promotional link name that keeps going ".repeat(3).trim();
    expect(s.text).toBe([
      'link "Home" @e6',
      "# Place an order",
      'spinbutton "Quantity" @e12: 1',
      "## Notes",
      'textbox "Notes" @e14',
      'button "Add to basket" @e15',
      'button "Remove" [disabled] @e16',
      'link "Gift ideas for the holidays" @e17',
      `link "${long.slice(0, 80)}…" @e19`,
    ].join("\n"));
    expect(s.text).not.toContain("Orders placed before noon");
    expect(s.text).not.toContain("navigation");
    expect(s.lines).toBe(9);
    // every ref stays resolvable, including the dropped duplicate
    expect(s.elements.map((e) => e.ref)).toEqual(["e6", "e12", "e14", "e15", "e16", "e17", "e18", "e19"]);
  });

  it("caps at maxLines like the full text", () => {
    const s = renderSnapshot(RAW, { interactive: true, maxLines: 2 });
    expect(s.text.split("\n")).toEqual(['link "Home" @e6', "# Place an order", "… 7 more lines (maxLines=2)"]);
    expect(s.truncated).toBe(true);
    expect(s.totalLines).toBe(9);
  });

  it("has a smaller default cap for callers that do not choose one", () => {
    expect(INTERACTIVE_MAX_LINES).toBe(100);
  });

  it("the full text is unchanged without the option", () => {
    expect(renderSnapshot(RAW).text).toContain("Orders placed before noon ship the same day.");
  });
});

describe("ref stepper observe interactive", () => {
  const driver = {
    refTargets: { documentKey: async () => "d1" },
    readPage: async () => ({ mode: "aria", aria: compactAriaSnapshot(RAW), url: "https://shop.test/", title: "Shop" }),
  };

  it("an interactive snapshot lists controls and headings, and its refs step like any other", async () => {
    const stepper = createRefStepper(driver as never, { sleep: async () => {} });
    const r = await stepper.snapshot({ interactive: true });
    if (!r.ok) throw new Error(r.message);
    expect(r.text).toContain('button "Add to basket" @e15');
    expect(r.text).not.toContain("Orders placed before noon");
    expect(r.refs).toBe(8);
    const full = await stepper.snapshot({});
    if (!full.ok) throw new Error(full.message);
    expect(full.text).toContain("Orders placed before noon");
  });

  it("an interactive observe without a cap uses the interactive default", async () => {
    const stepper = createRefStepper(driver as never, { sleep: async () => {} });
    const r = await stepper.snapshot({ interactive: true });
    if (!r.ok) throw new Error(r.message);
    expect(r.truncated).toBe(false);
    expect(r.totalLines).toBe(9);
  });
});
