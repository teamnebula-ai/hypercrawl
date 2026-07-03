import { describe, it, expect } from "vitest";
import { reduceDom, structuralDigest } from "./reduce-dom.js";

describe("reduceDom", () => {
  it("emits tag + id/class/data attributes for structural elements", () => {
    const out = reduceDom(`<main><h3 class="title" data-testid="t">Hello</h3><a href="/x">link</a></main>`);
    expect(out).toContain("h3");
    expect(out).toContain("title");
    expect(out).toContain("data-testid");
    expect(out).toContain("Hello");
  });
  it("drops script/style noise", () => {
    const out = reduceDom(`<body><script>evil()</script><p>keep</p></body>`);
    expect(out).toContain("keep");
    expect(out).not.toContain("evil");
  });
  it("caps output length at maxChars", () => {
    const big = "<div>" + "<p class='r'>row</p>".repeat(5000) + "</div>";
    expect(reduceDom(big, 1000).length).toBeLessThanOrEqual(1000);
  });
  it("skips an over-budget element instead of aborting the whole reduction", () => {
    // One mid-page element whose line exceeds the remaining budget must NOT
    // drop every later element — small ones that still fit should survive.
    const longAttr = "a".repeat(80);
    const html =
      `<body>` +
      `<p>FIRST</p>` +
      `<div class="${longAttr}" data-x="${longAttr}">BIGELEMENT</div>` +
      `<p>LASTONE</p>` +
      `</body>`;
    const out = reduceDom(html, 100);
    expect(out).toContain("FIRST"); // small element before the big one
    expect(out).toContain("LASTONE"); // small element AFTER the big one (was lost)
    expect(out).not.toContain("BIGELEMENT"); // the big one genuinely didn't fit
    expect(out.length).toBeLessThanOrEqual(100);
  });
});

describe("structuralDigest", () => {
  it("preserves nesting via indentation by structural depth", () => {
    const out = structuralDigest(
      `<main><section><ul><li class="item">A</li><li class="item">B</li></ul></section></main>`,
    );
    const lineOf = (frag: string) => out.split("\n").find((l) => l.includes(frag)) ?? "";
    const indent = (l: string) => l.length - l.trimStart().length;
    const main = lineOf("<main>");
    const section = lineOf("<section>");
    const ul = lineOf("<ul>");
    const li = lineOf("<li");
    // main is top-level (no indent); each deeper structural level indents more.
    expect(indent(main)).toBe(0);
    expect(indent(section)).toBeGreaterThan(indent(main));
    expect(indent(ul)).toBeGreaterThan(indent(section));
    expect(indent(li)).toBeGreaterThan(indent(ul));
  });

  it("collapses N similar siblings to a representative + ×N marker", () => {
    const html = `<ul>${'<li class="card">item</li>'.repeat(5)}</ul>`;
    const out = structuralDigest(html);
    // Exactly one representative <li> line, not five.
    expect((out.match(/<li/g) ?? []).length).toBe(1);
    expect(out).toContain("card");
    expect(out).toContain("(×5 similar)");
  });

  it("collapses each CONTIGUOUS run separately, not by global sibling count", () => {
    // Two same-signature runs split by a differently-classed sibling — the
    // classic "list with a featured/ad item in the middle". Each run must
    // surface its own representative + marker; the second run must NOT vanish
    // into the first via a global count.
    const html =
      `<ul>` +
      `<li class="item">alpha</li><li class="item">a2</li><li class="item">a3</li>` +
      `<li class="ad">promo</li>` +
      `<li class="item">bravo</li><li class="item">b2</li><li class="item">b3</li>` +
      `</ul>`;
    const out = structuralDigest(html);
    // Both runs collapse to ×3, not a single global ×6 that eats the 2nd run.
    expect((out.match(/similar\)/g) ?? []).length).toBe(2);
    expect(out).toContain("(×3 similar)");
    expect(out).not.toContain("×6");
    // The interrupting item and BOTH run representatives survive, in order.
    expect(out).toContain("promo");
    expect(out).toContain("alpha");
    expect(out).toContain("bravo"); // pre-fix: 2nd run folded away → absent
    expect(out.indexOf("alpha")).toBeLessThan(out.indexOf("promo"));
    expect(out.indexOf("promo")).toBeLessThan(out.indexOf("bravo"));
  });

  it("keeps two separate same-signature regions under one parent", () => {
    // No wrapping <main>: two card lists in one container, separated by a
    // heading. A global count would collapse both into one and drop the second.
    const html =
      `<div>` +
      `<h2>Section one</h2>` +
      `<p class="card">one-a</p><p class="card">one-b</p><p class="card">one-c</p>` +
      `<h2>Section two</h2>` +
      `<p class="card">two-a</p><p class="card">two-b</p><p class="card">two-c</p>` +
      `</div>`;
    const out = structuralDigest(html);
    expect((out.match(/similar\)/g) ?? []).length).toBe(2);
    expect(out).toContain("Section two");
    expect(out).toContain("two-a"); // pre-fix: absent (folded into region one)
  });

  it("does not collapse a run shorter than the threshold", () => {
    const out = structuralDigest(`<ul><li>one</li><li>two</li></ul>`);
    expect((out.match(/<li/g) ?? []).length).toBe(2);
    expect(out).not.toContain("similar");
  });

  it("surfaces landmarks, headings, and kept data-* attributes", () => {
    const out = structuralDigest(
      `<header><h1>Title</h1></header><main><h2 class="sub" data-id="q">Sub</h2><p>body</p></main><footer>foot</footer>`,
    );
    expect(out).toContain("<header>");
    expect(out).toContain("<h1>Title");
    expect(out).toContain("<main>");
    expect(out).toContain("<h2");
    expect(out).toContain("Sub");
    expect(out).toContain("data-id=\"q\"");
    expect(out).toContain("<footer>");
  });

  it("respects maxChars and keeps early top-level regions over deep ones", () => {
    // Distinct class per section (so nothing collapses) → many nested lines.
    let html = "<main>";
    for (let i = 0; i < 60; i++) {
      html += `<section class="c${i}"><ul><li class="x${i}">deep row ${i}</li></ul></section>`;
    }
    html += "</main>";
    const out = structuralDigest(html, 200);
    expect(out.length).toBeLessThanOrEqual(200);
    // The shallow top-level <main> survives while the deepest <li> rows are cut.
    expect(out).toContain("<main>");
    expect(out).not.toContain("deep row 59");
  });

  it("does not throw on empty or malformed HTML", () => {
    expect(() => structuralDigest("")).not.toThrow();
    expect(structuralDigest("")).toBe("");
    expect(() => structuralDigest("<div><p>hi<span>oops")).not.toThrow();
  });
});
