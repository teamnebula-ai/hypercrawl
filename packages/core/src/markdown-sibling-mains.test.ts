/**
 * Markdown main-content selection (F4) review fix: with two sibling <main> elements, each
 * main's neighbours stop at the next (or previous) main, so blocks keep document order.
 */
import { describe, expect, it } from "vitest";
import { htmlToMarkdown } from "./markdown.js";

describe("neighbours of sibling <main> elements", () => {
  it("a block after the second main comes after it (reviewer repro)", () => {
    const md = htmlToMarkdown(`<html><body><main><h2>Part A</h2><p>Alpha content that is long enough to count as text for selection.</p></main>
<main><h2>Part B</h2><p>Bravo content that is long enough to count as text for selection here.</p></main>
<div><h3>Closing notes</h3><p>These notes come after part B and close the page out.</p></div></body></html>`);
    const a = md.indexOf("Part A"), b = md.indexOf("Part B"), notes = md.indexOf("Closing notes");
    expect(a).toBeGreaterThanOrEqual(0);
    expect(b).toBeGreaterThan(a);
    expect(notes).toBeGreaterThan(b);
    expect(md.split("Closing notes").length).toBe(2);
  });

  it("a block before the first main, one between, and one after keep document order, once each", () => {
    const md = htmlToMarkdown(`<html><body><div><h1>Guide title</h1><p>An introduction to the guide that sits above both parts.</p></div>
<main><h2>Part A</h2><p>Alpha content that is long enough to count as text for selection.</p></main>
<div><h3>Interlude</h3><p>A bridging note that sits between the two main parts of the page.</p></div>
<main><h2>Part B</h2><p>Bravo content that is long enough to count as text for selection here.</p></main>
<div><h3>Closing notes</h3><p>These notes come after part B and close the page out.</p></div></body></html>`);
    const order = ["Guide title", "Part A", "Interlude", "Part B", "Closing notes"].map((s) => md.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((x, y) => x - y)).toEqual(order);
    for (const s of ["Guide title", "Interlude", "Closing notes"]) expect(md.split(s).length).toBe(2);
  });
});
